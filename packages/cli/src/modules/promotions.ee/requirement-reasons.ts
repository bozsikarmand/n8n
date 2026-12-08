import { UserError } from '@n8n/errors';
import { jsonParse } from 'n8n-workflow';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { z, ZodError } from 'zod';

import type { PackageFileSource } from '@/modules/n8n-packages/io/directory/package-directory-inventory-reader';
import { formatEntityFile } from '@/modules/n8n-packages/io/entity-file-format';
import { createManifestEntry, packageDirectory } from '@/modules/n8n-packages/io/manifest-entry';
import type { PackageManifest } from '@/modules/n8n-packages/spec/manifest.schema';
import { packageRequirementReasonSchema } from '@/modules/n8n-packages/spec/requirements.schema';

import { isMissing } from './promotion-working-directory.service';

/**
 * Why the package does not hold a credential or workflow that it needs. Promote writes the
 * reason in the folder that the dependency gets when the package holds it, so two merge
 * requests that each confirm a different one do not edit the same file. A reader cannot
 * derive the reason from the entity files.
 */
export const MISSING_DEPENDENCY_FILE = 'missing.json';

const COLLECTION_BY_KIND = { credential: 'credentials', workflow: 'workflows' } as const;

export type RequirementReasonKind = keyof typeof COLLECTION_BY_KIND;

const KIND_BY_DIRECTORY = new Map<string, RequirementReasonKind>([
	[packageDirectory(COLLECTION_BY_KIND.credential), 'credential'],
	[packageDirectory(COLLECTION_BY_KIND.workflow), 'workflow'],
]);

/** The folder gives the kind. The file holds the id, so a reader does not decode the path. */
export const missingDependencyFileSchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1).optional(),
	reason: packageRequirementReasonSchema,
});

type MissingDependencyFile = z.infer<typeof missingDependencyFileSchema>;

export type RequirementReason = MissingDependencyFile & { kind: RequirementReasonKind };

export function requirementReasonKey({ kind, id }: { kind: string; id: string }): string {
	return `${kind}:${id}`;
}

/**
 * The top-level entity folder, as the exporter names it for a dependency whose project is not
 * in the package: `credentials/<slug>-<id>/missing.json`.
 */
export function missingDependencyPath(
	kind: RequirementReasonKind,
	{ id, name }: { id: string; name?: string },
): string {
	const collection = COLLECTION_BY_KIND[kind];
	const { target } = createManifestEntry(collection, packageDirectory(collection), {
		id,
		name: name ?? '',
	});
	return `${target}/${MISSING_DEPENDENCY_FILE}`;
}

/** The kind of a `<collection>/<entry>/missing.json` path, or `undefined` for any other path. */
function kindOfPath(filePath: string): RequirementReasonKind | undefined {
	const segments = filePath.split('/');
	if (segments.length !== 3 || segments[2] !== MISSING_DEPENDENCY_FILE) return undefined;
	return KIND_BY_DIRECTORY.get(segments[0]);
}

function reasonsOf(manifest: PackageManifest): Array<{
	kind: RequirementReasonKind;
	row: ReasonRow;
}> {
	return [
		...(manifest.requirements?.credentials ?? []).map((row) => ({
			kind: 'credential' as const,
			row,
		})),
		...(manifest.requirements?.workflows ?? []).map((row) => ({ kind: 'workflow' as const, row })),
	];
}

type ReasonRow = { id: string; name?: string; reason?: RequirementReason['reason'] };

function reasonFileOf(row: ReasonRow): MissingDependencyFile | undefined {
	if (row.reason === undefined) return undefined;
	return {
		id: row.id,
		...(row.name !== undefined ? { name: row.name } : {}),
		reason: row.reason,
	};
}

/**
 * Brings the reason files of a package folder up to date and removes every other reason file.
 * - `listed` holds the rows that the branch still needs. A dependency without a row loses its file.
 * - `decided` holds the rows that this Promote checked. Their reason, or no reason, wins.
 * - For any other listed row, an existing file wins over the reason in `listed`. The manifest
 *   reason only fills in a file for a branch from before the reason files.
 * - A dependency that the package holds has no reason, so its file goes. A later Promote that
 *   misses it again must check it again.
 */
export async function writeRequirementReasons(
	packageFolder: string,
	{ listed, decided }: { listed: PackageManifest; decided: PackageManifest },
): Promise<void> {
	const decidedByKey = new Map(
		reasonsOf(decided).map(({ kind, row }) => [requirementReasonKey({ kind, id: row.id }), row]),
	);
	const existing = await readReasonFiles(packageFolder);
	const packaged = new Set([
		...(listed.credentials ?? []).map(({ id }) => requirementReasonKey({ kind: 'credential', id })),
		...(listed.workflows ?? []).map(({ id }) => requirementReasonKey({ kind: 'workflow', id })),
	]);

	const keep = new Set<string>();
	for (const { kind, row } of reasonsOf(listed)) {
		const key = requirementReasonKey({ kind, id: row.id });
		if (packaged.has(key)) continue;
		const decidedRow = decidedByKey.get(key);
		const content = decidedRow
			? reasonFileOf(decidedRow)
			: (existing.get(key) ?? reasonFileOf(row));
		if (content === undefined) continue;

		const relativePath = missingDependencyPath(kind, content);
		const filePath = path.join(packageFolder, relativePath);
		await fs.mkdir(path.dirname(filePath), { recursive: true });
		await fs.writeFile(filePath, formatEntityFile(content));
		keep.add(relativePath);
	}

	for (const relativePath of existing.paths) {
		if (keep.has(relativePath)) continue;
		const filePath = path.join(packageFolder, relativePath);
		await fs.rm(filePath, { force: true });
		const folder = path.dirname(filePath);
		if ((await fs.readdir(folder)).length === 0) await fs.rmdir(folder);
	}
}

/**
 * The reason files in a package folder, by kind and id. A file that is not valid has no key, so
 * it is only in `paths` and the caller removes it.
 */
async function readReasonFiles(
	packageFolder: string,
): Promise<{ paths: string[]; get: (key: string) => MissingDependencyFile | undefined }> {
	const paths: string[] = [];
	const byKey = new Map<string, MissingDependencyFile>();
	for (const [directory, kind] of KIND_BY_DIRECTORY) {
		let entries: string[];
		try {
			entries = await fs.readdir(path.join(packageFolder, directory));
		} catch (error) {
			if (isMissing(error)) continue;
			throw error;
		}
		for (const entry of entries) {
			const relativePath = path.posix.join(directory, entry, MISSING_DEPENDENCY_FILE);
			let raw: string;
			try {
				raw = await fs.readFile(path.join(packageFolder, relativePath), 'utf-8');
			} catch (error) {
				if (isMissing(error)) continue;
				throw error;
			}
			paths.push(relativePath);
			const parsed = missingDependencyFileSchema.safeParse(jsonParse(raw, { fallbackValue: null }));
			if (parsed.success)
				byKey.set(requirementReasonKey({ kind, id: parsed.data.id }), parsed.data);
		}
	}
	return { paths, get: (key) => byKey.get(key) };
}

/** Reads every reason file of a package. A file that is not valid stops the read. */
export async function readRequirementReasons(
	source: PackageFileSource,
): Promise<RequirementReason[]> {
	const files = (await source.listEntries()).flatMap((filePath) => {
		const kind = kindOfPath(filePath);
		return kind ? [{ filePath, kind }] : [];
	});
	files.sort((a, b) => a.filePath.localeCompare(b.filePath));

	const reasons: RequirementReason[] = [];
	const pathByKey = new Map<string, string>();
	for (const { filePath, kind } of files) {
		const raw = jsonParse<unknown>((await source.readFile(filePath)).toString('utf-8'), {
			errorMessage: `Package file at ${filePath} is not valid JSON.`,
		});
		let file: MissingDependencyFile;
		try {
			file = missingDependencyFileSchema.parse(raw);
		} catch (cause) {
			if (!(cause instanceof ZodError)) throw cause;
			throw new UserError(`Package file at ${filePath} failed schema validation.`, { cause });
		}
		const key = requirementReasonKey({ kind, id: file.id });
		const other = pathByKey.get(key);
		if (other !== undefined) {
			throw new UserError(
				`Package files at ${other} and ${filePath} are for the same ${kind} "${file.id}".`,
			);
		}
		pathByKey.set(key, filePath);
		reasons.push({ kind, ...file });
	}
	return reasons;
}

const legacyReasonRowsSchema = z.object({
	requirements: z
		.object({
			credentials: z.array(z.unknown()).optional(),
			workflows: z.array(z.unknown()).optional(),
		})
		.optional(),
});

/**
 * The reasons in a committed `manifest.json`, for a branch from before the reason files.
 * Rows that are not valid are left out: the manifest is only a fallback.
 */
export function legacyRequirementReasons(manifest: unknown): RequirementReason[] {
	const parsed = legacyReasonRowsSchema.safeParse(manifest);
	if (!parsed.success) return [];
	const { credentials = [], workflows = [] } = parsed.data.requirements ?? {};
	const rows = (kind: RequirementReasonKind, list: unknown[]): RequirementReason[] =>
		list.flatMap((row) => {
			const reason = missingDependencyFileSchema.safeParse(row);
			return reason.success ? [{ kind, ...reason.data }] : [];
		});
	return [...rows('credential', credentials), ...rows('workflow', workflows)];
}

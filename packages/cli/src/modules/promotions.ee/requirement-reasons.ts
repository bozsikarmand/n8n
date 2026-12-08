import { UserError } from '@n8n/errors';
import { jsonParse } from 'n8n-workflow';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { z, ZodError } from 'zod';

import type { PackageFileSource } from '@/modules/n8n-packages/io/directory/package-directory-inventory-reader';
import { formatEntityFile } from '@/modules/n8n-packages/io/entity-file-format';
import { encodeIdSegment } from '@/modules/n8n-packages/io/manifest-entry';
import type { PackageManifest } from '@/modules/n8n-packages/spec/manifest.schema';
import { packageRequirementReasonSchema } from '@/modules/n8n-packages/spec/requirements.schema';

import { isMissing } from './promotion-working-directory.service';

/**
 * Why the package does not hold a credential or workflow that it needs. Promote writes one
 * file for each such dependency, so two merge requests that each confirm a different one
 * do not edit the same file. A reader cannot derive the reason from the entity files.
 */
export const REQUIREMENT_REASONS_DIRECTORY = 'requirements/missing';
const REASON_FILE = 'reason.json';

const DIRECTORY_BY_KIND = { credential: 'credentials', workflow: 'workflows' } as const;

export type RequirementReasonKind = keyof typeof DIRECTORY_BY_KIND;

/** The file holds its own kind and id, so a reader does not decode them from the path. */
export const requirementReasonSchema = z.object({
	kind: z.enum(['credential', 'workflow']),
	id: z.string().min(1),
	name: z.string().min(1).optional(),
	reason: packageRequirementReasonSchema,
});

export type RequirementReason = z.infer<typeof requirementReasonSchema>;

export function requirementReasonKey({ kind, id }: { kind: string; id: string }): string {
	return `${kind}:${id}`;
}

export function requirementReasonPath(kind: RequirementReasonKind, id: string): string {
	return path.posix.join(
		REQUIREMENT_REASONS_DIRECTORY,
		DIRECTORY_BY_KIND[kind],
		encodeIdSegment(id),
		REASON_FILE,
	);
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

function reasonFileOf(kind: RequirementReasonKind, row: ReasonRow): RequirementReason | undefined {
	if (row.reason === undefined) return undefined;
	return {
		kind,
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
	const existing = await readReasonFolder(packageFolder);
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
			? reasonFileOf(kind, decidedRow)
			: (existing.get(key) ?? reasonFileOf(kind, row));
		if (content === undefined) continue;

		const relativePath = requirementReasonPath(kind, row.id);
		const filePath = path.join(packageFolder, relativePath);
		await fs.mkdir(path.dirname(filePath), { recursive: true });
		await fs.writeFile(filePath, formatEntityFile(content));
		keep.add(relativePath);
	}

	for (const relativePath of existing.paths) {
		if (!keep.has(relativePath))
			await fs.rm(path.join(packageFolder, relativePath), { force: true });
	}
}

/**
 * The reason files in a package folder, by kind and id. A file that is not valid has no key, so
 * it is only in `paths` and the caller removes it.
 */
async function readReasonFolder(
	packageFolder: string,
): Promise<{ paths: string[]; get: (key: string) => RequirementReason | undefined }> {
	let entries: string[];
	try {
		entries = await fs.readdir(path.join(packageFolder, REQUIREMENT_REASONS_DIRECTORY), {
			recursive: true,
		});
	} catch (error) {
		if (isMissing(error)) return { paths: [], get: () => undefined };
		throw error;
	}

	const paths: string[] = [];
	const byKey = new Map<string, RequirementReason>();
	for (const entry of entries) {
		const relativePath = path.posix.join(
			REQUIREMENT_REASONS_DIRECTORY,
			entry.split(path.sep).join('/'),
		);
		if (path.posix.basename(relativePath) !== REASON_FILE) continue;
		paths.push(relativePath);
		const raw = await fs.readFile(path.join(packageFolder, relativePath), 'utf-8');
		const parsed = requirementReasonSchema.safeParse(jsonParse(raw, { fallbackValue: null }));
		if (parsed.success) byKey.set(requirementReasonKey(parsed.data), parsed.data);
	}
	return { paths, get: (key) => byKey.get(key) };
}

/** Reads every reason file of a package. A file that is not valid stops the read. */
export async function readRequirementReasons(
	source: PackageFileSource,
): Promise<RequirementReason[]> {
	const prefix = `${REQUIREMENT_REASONS_DIRECTORY}/`;
	const files = (await source.listEntries())
		.filter((entry) => entry.startsWith(prefix) && path.posix.basename(entry) === REASON_FILE)
		.sort();

	const reasons: RequirementReason[] = [];
	const pathByKey = new Map<string, string>();
	for (const filePath of files) {
		const raw = jsonParse<unknown>((await source.readFile(filePath)).toString('utf-8'), {
			errorMessage: `Package reason file at ${filePath} is not valid JSON.`,
		});
		let reason: RequirementReason;
		try {
			reason = requirementReasonSchema.parse(raw);
		} catch (cause) {
			if (!(cause instanceof ZodError)) throw cause;
			throw new UserError(`Package reason file at ${filePath} failed schema validation.`, {
				cause,
			});
		}
		const key = requirementReasonKey(reason);
		const other = pathByKey.get(key);
		if (other !== undefined) {
			throw new UserError(
				`Package reason files at ${other} and ${filePath} are for the same ${reason.kind} "${reason.id}".`,
			);
		}
		pathByKey.set(key, filePath);
		reasons.push(reason);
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

const legacyReasonRowSchema = requirementReasonSchema.omit({ kind: true });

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
			const reason = legacyReasonRowSchema.safeParse(row);
			return reason.success ? [{ kind, ...reason.data }] : [];
		});
	return [...rows('credential', credentials), ...rows('workflow', workflows)];
}

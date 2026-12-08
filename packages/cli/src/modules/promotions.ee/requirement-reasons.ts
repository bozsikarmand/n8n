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
	row: { id: string; name?: string; reason?: RequirementReason['reason'] };
}> {
	return [
		...(manifest.requirements?.credentials ?? []).map((row) => ({
			kind: 'credential' as const,
			row,
		})),
		...(manifest.requirements?.workflows ?? []).map((row) => ({ kind: 'workflow' as const, row })),
	];
}

/**
 * Writes a reason file for each credential and workflow row of `manifest` that has a reason,
 * and removes the file of a row without one. Files of dependencies that `manifest` does not
 * list stay, because a selective push does not own them.
 */
export async function writeRequirementReasons(
	packageFolder: string,
	manifest: PackageManifest,
): Promise<void> {
	for (const { kind, row } of reasonsOf(manifest)) {
		const filePath = path.join(packageFolder, requirementReasonPath(kind, row.id));
		if (row.reason === undefined) {
			await fs.rm(filePath, { force: true });
			continue;
		}
		const content: RequirementReason = {
			kind,
			id: row.id,
			...(row.name !== undefined ? { name: row.name } : {}),
			reason: row.reason,
		};
		await fs.mkdir(path.dirname(filePath), { recursive: true });
		await fs.writeFile(filePath, formatEntityFile(content));
	}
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

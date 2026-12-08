import { UserError } from '@n8n/errors';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { PackageManifest } from '@/modules/n8n-packages/spec/manifest.schema';

import { GitCommitPackageReader } from '../git-commit-package-reader';
import {
	legacyRequirementReasons,
	readRequirementReasons,
	requirementReasonPath,
	writeRequirementReasons,
} from '../requirement-reasons';

const usedBy = [{ kind: 'workflow' as const, id: 'w1' }];

function manifestWith(requirements: PackageManifest['requirements']): PackageManifest {
	return { packageFormatVersion: '1', sourceN8nVersion: '1.0.0', sourceId: 'i1', requirements };
}

async function filesUnder(folder: string): Promise<Map<string, Buffer>> {
	const files = new Map<string, Buffer>();
	for (const entry of await readdir(folder, { recursive: true })) {
		const absolute = path.join(folder, entry);
		if ((await stat(absolute)).isFile()) {
			files.set(entry.split(path.sep).join('/'), await readFile(absolute));
		}
	}
	return files;
}

describe('requirement reasons', () => {
	let folder: string;

	beforeEach(async () => {
		folder = await mkdtemp(path.join(tmpdir(), 'requirement-reasons-'));
	});

	afterEach(async () => {
		await rm(folder, { recursive: true, force: true });
	});

	it('writes one file for each row with a reason and reads them back', async () => {
		await writeRequirementReasons(
			folder,
			manifestWith({
				credentials: [
					{ id: 'c1', name: 'Stripe', type: 'stripeApi', reason: 'confirmed-missing', usedBy },
					{ id: 'c2', name: 'Packaged', type: 'githubApi', usedBy },
				],
				workflows: [{ id: 'w9', reason: 'missing-on-source', usedBy }],
			}),
		);

		const files = await filesUnder(folder);
		expect([...files.keys()].sort()).toEqual([
			'requirements/missing/credentials/c1/reason.json',
			'requirements/missing/workflows/w9/reason.json',
		]);
		expect(await readRequirementReasons(new GitCommitPackageReader(files))).toEqual([
			{ kind: 'credential', id: 'c1', name: 'Stripe', reason: 'confirmed-missing' },
			{ kind: 'workflow', id: 'w9', reason: 'missing-on-source' },
		]);
	});

	it('removes the file of a listed row without a reason and keeps unlisted files', async () => {
		await writeRequirementReasons(
			folder,
			manifestWith({
				credentials: [
					{ id: 'c1', name: 'A', type: 'githubApi', reason: 'confirmed-missing', usedBy },
					{ id: 'c2', name: 'B', type: 'githubApi', reason: 'confirmed-missing', usedBy },
				],
			}),
		);

		// A selective push lists only the dependencies of its own workflows.
		await writeRequirementReasons(
			folder,
			manifestWith({ credentials: [{ id: 'c1', name: 'A', type: 'githubApi', usedBy }] }),
		);

		expect([...(await filesUnder(folder)).keys()]).toEqual([
			'requirements/missing/credentials/c2/reason.json',
		]);
	});

	it('encodes an id that is not safe in a path', () => {
		expect(requirementReasonPath('credential', 'a/b')).toBe(
			'requirements/missing/credentials/a.2Fb/reason.json',
		);
	});

	it('throws a UserError for two files with the same kind and id', async () => {
		const reason = { kind: 'credential', id: 'c1', reason: 'confirmed-missing' };
		const files = new Map([
			['requirements/missing/credentials/c1/reason.json', Buffer.from(JSON.stringify(reason))],
			['requirements/missing/credentials/copy/reason.json', Buffer.from(JSON.stringify(reason))],
		]);

		await expect(readRequirementReasons(new GitCommitPackageReader(files))).rejects.toThrow(
			UserError,
		);
	});

	it('reads the reasons of a committed manifest and skips rows that are not valid', () => {
		expect(
			legacyRequirementReasons({
				requirements: {
					credentials: [
						{ id: 'c1', name: 'Stripe', reason: 'confirmed-missing', usedBy },
						{ id: 'c2', reason: 'unknown' },
						{ id: 'c3' },
					],
					workflows: [{ id: 'w9', reason: 'missing-on-source', usedBy }],
				},
			}),
		).toEqual([
			{ kind: 'credential', id: 'c1', name: 'Stripe', reason: 'confirmed-missing' },
			{ kind: 'workflow', id: 'w9', reason: 'missing-on-source' },
		]);
		expect(legacyRequirementReasons('not a manifest')).toEqual([]);
	});
});

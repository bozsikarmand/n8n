import { UserError } from '@n8n/errors';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { PackageManifest } from '@/modules/n8n-packages/spec/manifest.schema';

import { GitCommitPackageReader } from '../git-commit-package-reader';
import {
	legacyRequirementReasons,
	readRequirementReasons,
	missingDependencyPath,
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

	const credential = (id: string, reason?: 'confirmed-missing' | 'missing-on-source') => ({
		id,
		name: `Name ${id}`,
		type: 'githubApi',
		...(reason ? { reason } : {}),
		usedBy,
	});
	const sync = async (listed: PackageManifest, decided = listed) =>
		await writeRequirementReasons(folder, { listed, decided });
	const reasonFiles = async () =>
		await readRequirementReasons(new GitCommitPackageReader(await filesUnder(folder)));

	it('writes one file for each row with a reason and reads them back', async () => {
		await sync(
			manifestWith({
				credentials: [
					{ id: 'c1', name: 'Stripe', type: 'stripeApi', reason: 'confirmed-missing', usedBy },
					{ id: 'c2', name: 'Packaged', type: 'githubApi', usedBy },
				],
				workflows: [{ id: 'w9', reason: 'missing-on-source', usedBy }],
			}),
		);

		expect([...(await filesUnder(folder)).keys()].sort()).toEqual([
			'credentials/stripe-c1/missing.json',
			'workflows/workflow-w9/missing.json',
		]);
		expect(await reasonFiles()).toEqual([
			{ kind: 'credential', id: 'c1', name: 'Stripe', reason: 'confirmed-missing' },
			{ kind: 'workflow', id: 'w9', reason: 'missing-on-source' },
		]);
	});

	it('removes the file of a dependency that the branch no longer lists', async () => {
		await sync(
			manifestWith({
				credentials: [credential('c1', 'confirmed-missing'), credential('c2', 'confirmed-missing')],
			}),
		);

		await sync(manifestWith({ credentials: [credential('c2', 'confirmed-missing')] }));

		expect([...(await filesUnder(folder)).keys()]).toEqual(['credentials/name-c2-c2/missing.json']);
	});

	it('moves the file of a dependency that has a new name', async () => {
		await sync(manifestWith({ credentials: [credential('c1', 'confirmed-missing')] }));

		await sync(
			manifestWith({
				credentials: [{ ...credential('c1', 'confirmed-missing'), name: 'Renamed' }],
			}),
		);

		expect([...(await filesUnder(folder)).keys()]).toEqual(['credentials/renamed-c1/missing.json']);
	});

	it('keeps the file of a listed row that this Promote did not check, over the manifest', async () => {
		await sync(manifestWith({ credentials: [credential('c1', 'confirmed-missing')] }));

		// The manifest lost the reason, for example in a merge that took one side.
		await sync(
			manifestWith({ credentials: [credential('c1'), credential('c2', 'missing-on-source')] }),
			manifestWith({ credentials: [credential('c2', 'missing-on-source')] }),
		);

		expect(await reasonFiles()).toEqual([
			{ kind: 'credential', id: 'c1', name: 'Name c1', reason: 'confirmed-missing' },
			{ kind: 'credential', id: 'c2', name: 'Name c2', reason: 'missing-on-source' },
		]);
	});

	it('uses the reason of this Promote for its own rows', async () => {
		await sync(manifestWith({ credentials: [credential('c1', 'confirmed-missing')] }));

		await sync(
			manifestWith({ credentials: [credential('c1', 'confirmed-missing')] }),
			manifestWith({ credentials: [credential('c1')] }),
		);

		expect(await reasonFiles()).toEqual([]);
	});

	it('removes the file of a dependency that the package now holds', async () => {
		await sync(manifestWith({ credentials: [credential('c1', 'confirmed-missing')] }));

		// Another project promoted the credential. This Promote did not check its row.
		await sync(
			{
				...manifestWith({ credentials: [credential('c1')] }),
				credentials: [{ id: 'c1', name: 'Name c1', target: 'credentials/name-c1' }],
			},
			manifestWith({}),
		);

		expect(await reasonFiles()).toEqual([]);
	});

	it('writes a file for a manifest reason on a branch from before the reason files', async () => {
		await sync(
			manifestWith({ credentials: [credential('c1', 'confirmed-missing'), credential('c2')] }),
			manifestWith({ credentials: [credential('c2')] }),
		);

		expect(await reasonFiles()).toEqual([
			{ kind: 'credential', id: 'c1', name: 'Name c1', reason: 'confirmed-missing' },
		]);
	});

	it('replaces a reason file that is not valid', async () => {
		const filePath = path.join(
			folder,
			missingDependencyPath('credential', { id: 'c1', name: 'Name c1' }),
		);
		await mkdir(path.dirname(filePath), { recursive: true });
		await writeFile(filePath, '{ not json');

		await sync(
			manifestWith({ credentials: [credential('c1', 'missing-on-source')] }),
			manifestWith({}),
		);

		expect(await reasonFiles()).toEqual([
			{ kind: 'credential', id: 'c1', name: 'Name c1', reason: 'missing-on-source' },
		]);
	});

	it('encodes an id that is not safe in a path', () => {
		expect(missingDependencyPath('credential', { id: 'a/b' })).toBe(
			'credentials/credential-a.2Fb/missing.json',
		);
	});

	it('throws a UserError for two files with the same kind and id', async () => {
		const reason = { id: 'c1', reason: 'confirmed-missing' };
		const files = new Map([
			['credentials/a-c1/missing.json', Buffer.from(JSON.stringify(reason))],
			['credentials/b-c1/missing.json', Buffer.from(JSON.stringify(reason))],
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

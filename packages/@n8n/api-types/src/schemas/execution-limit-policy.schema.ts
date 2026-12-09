import { z } from 'zod';

import {
	executionLimitMaxExecutionsSchema,
	executionLimitPeriodUnitSchema,
} from './execution-limit-settings.schema';

export const executionLimitPolicySchema = z.object({
	id: z.string(),
	name: z.string().nullable(),
	periodUnit: executionLimitPeriodUnitSchema,
	maxExecutions: executionLimitMaxExecutionsSchema.nullable(),
});

export type ExecutionLimitPolicyValues = z.infer<typeof executionLimitPolicySchema>;

export const executionLimitPolicyScopeSchema = z.enum([
	'instance',
	'newProjects',
	'personalProjects',
]);

export type ExecutionLimitPolicyScope = z.infer<typeof executionLimitPolicyScopeSchema>;

export const projectLimitSourceSchema = z.enum(['none', 'project', 'policy']);

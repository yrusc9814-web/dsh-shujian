import { z } from 'zod';

export const importQuerySchema = z.object({ userName: z.string().trim().min(1).max(80) });
export const importIdParamsSchema = z.object({ id: z.string().uuid() });

export type ImportQuery = z.infer<typeof importQuerySchema>;

export const importStatusValues = ['queued', 'parsing', 'importing', 'building_evidence', 'completed', 'duplicate', 'failed'] as const;

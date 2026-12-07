// src/routes/v1/models.ts
// OpenAI-compatible model listing routes

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env } from '../../types.js';
import { getPublicModels } from '../../router.js';

export const v1ModelRoutes = new Hono<{ Bindings: Env }>();

// GET /v1/models — List all models across providers
v1ModelRoutes.get('/models', async (c: Context<{ Bindings: Env }>) => {
	const models = await getPublicModels(c.env);
	// Strip internal _providerId/_providerIds from response — Cherry Studio / clients may group by it
	const cleanModels = models.map(({ _providerId, _providerIds, ...rest }) => rest);
	return c.json({ object: 'list', data: cleanModels });
});

// GET /v1/models/:modelId — Get single model by ID (supports slash-containing IDs)
v1ModelRoutes.get('/models/:modelId{.+}', async (c: Context<{ Bindings: Env }>) => {
	const rawParam = c.req.param('modelId');
	if (!rawParam) {
		return c.json(
			{ error: { message: 'Model ID is required', type: 'invalid_request_error' } },
			400,
		);
	}
	let modelId: string;
	try {
		modelId = decodeURIComponent(rawParam);
	} catch {
		modelId = rawParam;
	}
	const models = await getPublicModels(c.env);
	const found = models.find((m) => m.id === modelId);
	if (!found) {
		return c.json(
			{ error: { message: `Model not found: ${modelId}`, type: 'invalid_request_error' } },
			404,
		);
	}
	const { _providerId, _providerIds, ...clean } = found;
	return c.json(clean);
});

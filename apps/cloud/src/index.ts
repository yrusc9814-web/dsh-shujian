import { EMPTY_STATE_COPY_MAP, ERROR_COPY_MAP } from '@glint/core';
import { Hono } from 'hono';

const app = new Hono();

app.get('/health', (c) =>
  c.json({
    ok: true,
    service: 'glint-cloud',
    copyCatalog: {
      errors: Object.keys(ERROR_COPY_MAP).length,
      emptyStates: Object.keys(EMPTY_STATE_COPY_MAP).length,
    },
  }),
);

export default app;

import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  PRESETS_PATH,
  SETTINGS_PATH,
  type Preset,
  type SettingsErrorBody,
  type SettingsView,
} from '@artscii/shared/settings';
import type { Db } from '../db/database.ts';
import {
  SettingsError,
  createPreset,
  deletePreset,
  presets,
  saveGlobalSettings,
  settingsView,
  updatePreset,
} from './service.ts';

export interface SettingsRoutesOptions {
  db: Db;
  now?: () => Date;
}

function refuse(reply: FastifyReply, err: unknown): FastifyReply {
  if (!(err instanceof SettingsError)) throw err;
  const body: SettingsErrorBody = { error: err.message, problems: err.problems };
  return reply.code(err.statusCode).send(body);
}

export function settingsRoutes(app: FastifyInstance, options: SettingsRoutesOptions): void {
  const { db } = options;
  const now = options.now ?? (() => new Date());

  app.get(SETTINGS_PATH, async (): Promise<SettingsView> => settingsView(db));

  app.put(SETTINGS_PATH, async (req, reply): Promise<SettingsView | SettingsErrorBody> => {
    try {
      return saveGlobalSettings(db, req.body, now());
    } catch (err) {
      return refuse(reply, err);
    }
  });

  app.get(PRESETS_PATH, async (): Promise<Preset[]> => presets(db));

  app.post(PRESETS_PATH, async (req, reply): Promise<Preset | SettingsErrorBody> => {
    try {
      return reply.code(201).send(createPreset(db, req.body, now()));
    } catch (err) {
      return refuse(reply, err);
    }
  });

  app.put<{ Params: { id: string } }>(
    `${PRESETS_PATH}/:id`,
    async (req, reply): Promise<Preset | SettingsErrorBody> => {
      try {
        return updatePreset(db, req.params.id, req.body, now());
      } catch (err) {
        return refuse(reply, err);
      }
    },
  );

  app.delete<{ Params: { id: string } }>(`${PRESETS_PATH}/:id`, async (req, reply) => {
    try {
      deletePreset(db, req.params.id);
      return reply.code(204).send();
    } catch (err) {
      return refuse(reply, err);
    }
  });
}

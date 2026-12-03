import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { agentId, Fault, type User } from '../domain/actions.ts';

const bearer = z.string().regex(/^[A-Za-z0-9._~+/-]{32,256}={0,2}$/);
export const workspaceId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/);
const config = z.array(z.strictObject({
  id: agentId,
  token: bearer,
  publisher: z.boolean().optional(),
  workspaces: z.array(workspaceId).min(1).optional(),
})).min(1);

const digest = (token: string) => createHash('sha256').update(token).digest();

export interface AgentAccess {
  user: User;
  workspaces: readonly string[];
}

export function validateWorkspaces(workspaces: readonly string[]): readonly string[] {
  if (workspaces.length === 0) throw new Error('At least one workspace is required');
  if (new Set(workspaces).size !== workspaces.length) throw new Error('Workspace IDs must be unique');
  for (const workspace of workspaces) workspaceId.parse(workspace);
  return workspaces;
}

export function createAuth(agents: unknown, workspaces: readonly string[]) {
  const entries = config.parse(agents);
  if (new Set(entries.map(({ id }) => id)).size !== entries.length
    || new Set(entries.map(({ token }) => token)).size !== entries.length) {
    throw new Error('Agent IDs and bearer tokens must be unique');
  }
  const identities = entries.map(({ token, workspaces: allowed, ...user }) => {
    if (!allowed) {
      const only = workspaces[0];
      if (workspaces.length !== 1 || !only) throw new Error(`Agent ${user.id} needs a workspaces list`);
      return { hash: digest(token), access: { user, workspaces: [only] } };
    }
    if (new Set(allowed).size !== allowed.length) throw new Error(`Agent ${user.id} has duplicate workspaces`);
    for (const workspace of allowed) {
      if (!workspaces.includes(workspace)) throw new Error(`Agent ${user.id} refers to an unknown workspace`);
    }
    return { hash: digest(token), access: { user, workspaces: allowed } };
  });

  function requireUser(req: IncomingMessage, res: ServerResponse): AgentAccess {
    const header = /^Bearer (\S{32,258})$/i.exec(req.headers.authorization ?? '');
    const candidate = bearer.safeParse(header?.[1]);
    if (candidate.success) {
      const hash = digest(candidate.data);
      const identity = identities.find(({ hash: expected }) => timingSafeEqual(hash, expected));
      if (identity) return identity.access;
    }
    res.setHeader('www-authenticate', 'Bearer');
    throw new Fault('unauthorized', 401);
  }

  return { identities, requireUser };
}

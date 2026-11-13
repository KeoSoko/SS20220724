import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { workspaceInvites } from '@shared/schema';

/**
 * Regression test for the workspace-invite-acceptance flow.
 *
 * Original bug: accepting a workspace invite cancelled the *invitee's own*
 * paid subscription. The fix (Workspace Subscription Inheritance) removed that
 * call — access now inherits from the workspace owner, so the invitee's own
 * subscription must be left completely untouched.
 *
 * This test locks that behaviour in two complementary ways:
 *   1. Behavioural — drives the REAL accept-invite handler and asserts a
 *      membership is created while `billingService.cancelSubscription` is never
 *      called and the invitee's subscription is never read or written.
 *   2. Source invariant — statically guarantees the handler body can never
 *      reintroduce a `cancelSubscription` / `userSubscriptions` write on ANY
 *      branch, even ones the behavioural happy-path doesn't exercise.
 */

// --- Spies we assert on -----------------------------------------------------
const cancelSubscription = vi.fn();
const getUser = vi.fn();
const getUserSubscription = vi.fn();

// --- Mock side-effecting / heavy modules so importing ./routes is clean -----
vi.mock('./auth', () => ({ setupAuth: vi.fn(), comparePasswords: vi.fn() }));
vi.mock('./admin-routes', () => ({ registerAdminRoutes: vi.fn() }));
vi.mock('./vite', () => ({ log: vi.fn(), setupVite: vi.fn(), serveStatic: vi.fn() }));
vi.mock('./billing-service', () => ({ billingService: { cancelSubscription } }));
vi.mock('./storage', () => ({ storage: { getUser, getUserSubscription } }));

// --- Drizzle-style db mock --------------------------------------------------
// A queue feeds the handler's sequential reads in call order.
let selectQueue: any[] = [];
const takeNext = () => (selectQueue.length ? selectQueue.shift() : []);

function makeSelectChain(): any {
  const chain: any = {
    from: () => chain,
    where: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    groupBy: () => chain,
    orderBy: () => Promise.resolve(takeNext()),
    limit: () => Promise.resolve(takeNext()),
    // Make the chain awaitable for selects that end without .limit().
    then: (resolve: any, reject: any) => Promise.resolve(takeNext()).then(resolve, reject),
  };
  return chain;
}

// Records every row object inserted / updated via the transaction.
const insertedValues: any[] = [];
const updatedSets: any[] = [];

const insertBuilder = () => ({
  values: (v: any) => { insertedValues.push(v); return Promise.resolve(); },
});
const updateBuilder = () => ({
  set: (v: any) => { updatedSets.push(v); return { where: () => Promise.resolve() }; },
});
const deleteBuilder = () => ({ where: () => Promise.resolve() });

const txMock = {
  select: () => makeSelectChain(),
  insert: vi.fn(() => insertBuilder()),
  update: vi.fn(() => updateBuilder()),
  delete: vi.fn(() => deleteBuilder()),
};

const dbMock: any = {
  select: () => makeSelectChain(),
  insert: () => insertBuilder(),
  update: vi.fn(() => updateBuilder()),
  delete: vi.fn(() => deleteBuilder()),
  transaction: async (cb: any) => cb(txMock),
  query: { users: { findFirst: async () => undefined } },
};

vi.mock('./db', () => ({ db: dbMock, pool: {} }));

// --- Capture the real handler by registering routes on a fake app -----------
// registerRoutes() calls many Express app methods at registration time
// (app.post/get/use, but also app.param, app.set, etc.). A Proxy handles every
// method generically: route registrars record their handlers, everything else
// is a harmless no-op that returns the app for chaining.
async function captureAcceptInviteHandler(): Promise<(req: any, res: any) => any> {
  const registered: Record<string, Map<string, Function[]>> = {};
  const routeMethods = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'all', 'use']);

  const target: any = function () {}; // function target so http.createServer(app) accepts it
  const proxy: any = new Proxy(target, {
    get(t, prop) {
      if (typeof prop === 'symbol') return (t as any)[prop];
      if (prop === 'locals') return {};
      if (routeMethods.has(prop as string)) {
        return (...args: any[]) => {
          if (typeof args[0] === 'string') {
            const handlers = args.slice(1).filter((a) => typeof a === 'function');
            if (handlers.length) (registered[prop as string] ||= new Map()).set(args[0], handlers);
          }
          return proxy;
        };
      }
      // param, set, engine, enable, disable, on, once, etc. -> chainable no-op
      return () => proxy;
    },
  });

  const { registerRoutes } = await import('./routes');
  await registerRoutes(proxy);

  const handlers = registered['post']?.get('/api/workspace/accept-invite');
  if (!handlers || handlers.length === 0) {
    throw new Error('accept-invite handler was not registered');
  }
  return handlers[handlers.length - 1] as any;
}

const future = () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

function makeRes() {
  const res: any = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  res.sendStatus = vi.fn(() => res);
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  selectQueue = [];
  insertedValues.length = 0;
  updatedSets.length = 0;
});

describe('POST /api/workspace/accept-invite (behavioural)', () => {
  // Importing ./routes pulls in a large module graph; do it once with a
  // generous timeout so it never counts against the per-test 5s limit.
  let handler: (req: any, res: any) => any;
  beforeAll(async () => {
    handler = await captureAcceptInviteHandler();
  }, 30000);

  it.each([false, true])('keeps private ownership and billing untouched when migrateData=%s', async (migrateData) => {
    // Invitee (user 7) belongs to their own workspace (2) and joins workspace 100.
    getUser.mockImplementation(async (id: number) =>
      id === 7 ? { id: 7, workspaceId: 2, username: 'Invitee', email: 'invitee@x.com' } : undefined,
    );
    // If the invitee's own subscription were inspected, this would record a call.
    getUserSubscription.mockResolvedValue({ status: 'active', nextBillingDate: future() });

    const invite = {
      id: 55,
      token: 'tok123',
      workspaceId: 100,
      email: 'invitee@x.com',
      role: 'editor',
      invitedByUserId: 1,
      acceptedAt: null,
      expiresAt: future(),
    };

    // Read order: invite lookup, existing membership, current ownership, owner check.
    selectQueue = [[invite], [], [], []];

    const req: any = {
      body: { token: 'tok123', migrateData },
      isAuthenticated: () => true,
      user: { id: 7 },
    };
    const res = makeRes();

    await handler(req, res);

    // (1) Membership created for the invitee in the target workspace.
    expect(txMock.insert).toHaveBeenCalledTimes(1);
    expect(insertedValues).toEqual([
      expect.objectContaining({ workspaceId: 100, userId: 7, role: 'editor' }),
    ]);

    // Membership is billing coverage, not a transfer of private ownership/data.
    // The only permitted update is marking this invitation accepted.
    expect(txMock.update).toHaveBeenCalledExactlyOnceWith(workspaceInvites);
    expect(updatedSets).toEqual([{ acceptedAt: expect.any(Date) }]);
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(txMock.delete).not.toHaveBeenCalled();
    expect(dbMock.delete).not.toHaveBeenCalled();
    expect((await getUser(7)).workspaceId).toBe(2);

    // (3) cancelSubscription must NEVER be called during invite acceptance.
    expect(cancelSubscription).not.toHaveBeenCalled();

    // (4) Invitee's own subscription is never even read, let alone modified.
    //     => status & cancelled_at are untouched, no subscription_cancelled audit.
    expect(getUserSubscription).not.toHaveBeenCalled();
    expect(insertedValues).not.toContainEqual(
      expect.objectContaining({ eventType: 'subscription_cancelled' }),
    );
    expect(updatedSets).not.toContainEqual(
      expect.objectContaining({ status: expect.anything() }),
    );
    expect(updatedSets).not.toContainEqual(
      expect.objectContaining({ cancelledAt: expect.anything() }),
    );

    // Happy-path response.
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, workspaceId: 100, role: 'editor' }),
    );
    expect(res.status).not.toHaveBeenCalledWith(500);
  });
});

describe('accept-invite handler (source invariant)', () => {
  it('handler body contains no cancelSubscription call or user_subscriptions write', () => {
    const source = readFileSync(join(__dirname, 'routes.ts'), 'utf8');
    const start = source.indexOf('app.post("/api/workspace/accept-invite"');
    expect(start).toBeGreaterThan(-1);
    // The handler ends where the next route registration begins.
    const end = source.indexOf('app.delete("/api/workspace/invite/:inviteId"', start);
    expect(end).toBeGreaterThan(start);

    const handlerSource = source.slice(start, end);

    // The bug guard: this flow must never cancel a subscription...
    expect(handlerSource).not.toMatch(/cancelSubscription/);
    // ...nor write to the user_subscriptions table in any form...
    expect(handlerSource).not.toMatch(/update\(\s*userSubscriptions/);
    expect(handlerSource).not.toMatch(/insert\(\s*userSubscriptions/);
    // ...nor emit a subscription_cancelled audit event from this flow.
    expect(handlerSource).not.toMatch(/subscription_cancelled/);
    expect(handlerSource).not.toMatch(/insert\(\s*billingEvents/);

    // The membership/acceptance contract must not move private data or ownership.
    expect(handlerSource).toMatch(/insert\(workspaceMembers\)/);
    expect(handlerSource).toMatch(/update\(workspaceInvites\)/);
    expect(handlerSource).not.toMatch(/update\(\s*(users|workspaces|receipts)\b/);
  });
});

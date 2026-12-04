import { fail } from "./errors.mjs";

/**
 * Roles and the exact operations each role may perform.  The domain never
 * infers a role from a request payload: the caller must pass an actor that is
 * registered with the site, and every mutating command is checked here.
 *
 * Deliberate separation:
 *   - a dispatcher may promise and target power but may never isolate or
 *     release a cluster;
 *   - a safety operator may isolate/release and confirm readiness but may not
 *     change an external commitment;
 *   - only the external park scheduler may accept or reject a revision of a
 *     commitment that is already effective.
 */
export const PERMISSIONS = Object.freeze({
  site_dispatcher: Object.freeze([
    "device.admit",
    "contract.accept",
    "commitment.open",
    "commitment.request_revision",
    "target.issue",
    "target.acknowledge",
    "telemetry.ingest",
    "window.settle",
    "report.query",
  ]),
  safety_operator: Object.freeze([
    "device.admit",
    "contract.accept",
    "cluster.isolate",
    "cluster.release",
    "cluster.self_check",
    "cluster.config_confirm",
    "controller.boundary",
    "controller.autonomy_report",
    "controller.reconnect",
    "telemetry.ingest",
    "meter.ingest",
    "window.settle",
    "report.query",
  ]),
  park_scheduler: Object.freeze([
    "target.request",
    "commitment.external_accept",
    "commitment.external_reject",
    "report.query",
  ]),
});

export class ActorDirectory {
  constructor() {
    this._actors = new Map();
  }

  register({ actorId, role, label = null }) {
    if (!actorId || !role) fail("invalid_actor", "actorId 和 role 必须给出");
    if (!PERMISSIONS[role]) fail("invalid_actor", `未知角色：${role}`, { role });
    if (this._actors.has(actorId)) fail("actor_duplicate", `角色标识重复：${actorId}`);
    const actor = { actorId, role, label };
    this._actors.set(actorId, actor);
    return { ...actor };
  }

  get(actorId) {
    return this._actors.get(actorId) ?? null;
  }

  list() {
    return [...this._actors.values()].map((actor) => ({ ...actor }));
  }

  /** Resolve an actor reference (id string or object) and enforce a permission. */
  authorize(actorRef, permission) {
    const actorId = typeof actorRef === "string" ? actorRef : actorRef?.actorId;
    const actor = this._actors.get(actorId);
    if (!actor) fail("unknown_actor", `未登记的操作方：${actorId}`, { actorId, permission });
    const allowed = PERMISSIONS[actor.role] ?? [];
    if (!allowed.includes(permission)) {
      fail("actor_not_allowed", `角色 ${actor.role} 无权执行 ${permission}`, {
        actorId: actor.actorId,
        role: actor.role,
        permission,
      });
    }
    return { ...actor };
  }
}

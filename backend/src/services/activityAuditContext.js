const { AsyncLocalStorage } = require("node:async_hooks");

const activityAuditContext = new AsyncLocalStorage();

// Business controllers that already write a detailed audit event take
// precedence over the general request audit for the same authenticated actor.
const markAuditRecorded = (actorId) => {
  activityAuditContext.getStore()?.recordedActors.add(String(actorId));
};

module.exports = { activityAuditContext, markAuditRecorded };

#!/usr/bin/env node
"use strict";
// UI-state isolation only: synthetic owner, assessment and coordinator boundaries.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { createHash } = require("node:crypto"), { createRequire } = require("node:module");
const sha = value => createHash("sha256").update(value).digest("hex");
const root = process.argv.includes("--production-root") ? path.resolve(process.argv[process.argv.indexOf("--production-root") + 1]) : path.resolve(__dirname, ".."), source = path.join(root, "src/lib/site/delegation");
const vector = require("./fixtures/stake-builder.json").vectors[0];
const initialTime = 1596059091000 + Number(BigInt(vector.constructionSlot) - 4492800n) * 1000;
const descriptors = [], descriptorChecks = [], socketRestores = [], modules = new Map(), overrides = new Map(), publicImports = new Map();
let active, outward = 0;
function replace(object, name, descriptor) {
  const old = Object.getOwnPropertyDescriptor(object, name); descriptorChecks.push({ object, name, old }); descriptors.push(() => old ? Object.defineProperty(object, name, old) : delete object[name]);
  Object.defineProperty(object, name, { configurable: true, ...descriptor });
}
function refused(kind) { outward++; if (active) active.refused.push(kind); throw Error("REFUSED_OUTWARD_" + kind); }
function eventTarget() {
  const listeners = new Map();
  return { addEventListener(name, listener) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(listener); },
    removeEventListener(name, listener) { listeners.get(name)?.delete(listener); },
    dispatchEvent(event) { for (const f of [...listeners.get(event.type) ?? []]) f(event); },
    count() { return [...listeners.values()].reduce((n, s) => n + s.size, 0); } };
}
function schedule(callback, delay = 0) {
  assert(active, "SCHEDULER_HAS_CASE"); const id = ++active.nextTimer;
  active.timers.set(id, { callback, delay, deadline: active.now + delay }); active.scheduled.push({ id, delay, deadline: active.now + delay }); return id;
}
function clear(id) { if (active?.timers.delete(id)) active.cleared++; }
async function settle() { for (let i = 0; i < 80; i++) await Promise.resolve(); }
function deferred() {
  let resolve; const result = { promise: new Promise(r => resolve = r), done: false, release(value) { if (!result.done) { result.done = true; resolve(value); } } };
  active.deferred.push(result); return result;
}
function load(name, actual = false) {
  const file = path.resolve(source, name + ".ts");
  assert.equal(path.dirname(file), source, "PRODUCTION_MODULE_SCOPE");
  if (!modules.has(file)) {
    const original = fs.readFileSync(file, "utf8"), ts = require("typescript");
    const compiled = ts.transpileModule(original, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017, esModuleInterop: true }, reportDiagnostics: true });
    assert.equal(compiled.diagnostics.length, 0, "PRODUCTION_TRANSPILE_HEALTHY");
    const module = { exports: {}, sourceSHA256: sha(original), compiledSHA256: sha(compiled.outputText) }; modules.set(file, module);
    const localRequire = id => {
      if (id.startsWith(".")) return load(path.relative(source, path.resolve(path.dirname(file), id)));
      const resolve = createRequire(__filename), resolved = resolve.resolve(id); publicImports.set(id, { file: path.relative(root, resolved), sha256: sha(fs.readFileSync(resolved)) }); return resolve(id);
    };
    vm.runInThisContext(`(function(require,module,exports,setTimeout,clearTimeout){${compiled.outputText}\n})`, { filename: file })(localRequire, module, module.exports, schedule, clear);
  }
  const result = modules.get(file).exports; return actual || !overrides.has(name) ? result : overrides.get(name)(result);
}
let walletModule, coordinationModule, controller, raw, messages;
function assessment(status = "ready", code = null) {
  if (status === "refused") return { status, code, message: "Synthetic assessment" };
  const now = active.now, slot = BigInt(vector.constructionSlot), tip = { slot, hash: "aa".repeat(32), epoch: 664n, observedAt: now };
  const input = { txId: vector.inputId, index: 0n, addressHex: vector.addressHex, lovelace: BigInt(vector.funding), assets: {}, datum: null, referenceScript: null };
  const context = { networkId: 1, revision: active.owner.getState().revision, changeAddressHex: vector.addressHex, stakeKeyHash: vector.stakeKeyHash, bindingObservedAt: now,
    registration: "registered", currentPoolHash: null, registrationObservedAt: now, constructionTip: { ...tip }, currentTip: { ...tip },
    slotConfig: { zeroTime: 1596059091000n, zeroSlot: 4492800n, slotLength: 1000 },
    parameters: { identity: "b1848e36b120c1f2276f0435482d2dfa6e6ac15445faef6612012a054641d57a", epoch: 664n, observedAt: now,
      minFeeCoefficient: 44n, minFeeConstant: 155381n, stakeDeposit: 2000000n, coinsPerUTxOByte: 4310n, maxTxSize: 16384n, maxValueSize: 5000n },
    wallet: { complete: true, observedAt: now, utxos: [input] }, provider: { observedAt: now, utxos: [{ ...input, unspent: true }] }, now };
  return { status, context, provenance: { observedAt: now, requests: 0, currentTip: tip, identity: { semantics: "synthetic", eligibility: "synthetic" } }, display: { stakeBalance: "100000000" } };
}
function syntheticOwner() {
  let state = { phase: "disconnected", walletId: null, revision: 0, observation: null, error: null }, disposed = false;
  const listeners = new Set();
  const update = patch => { state = { ...state, ...patch }; for (const f of [...listeners]) f(); };
  function acquire() { update({ phase: "acquiring", observation: null }); }
  function observed(patch = {}) {
    const binding = active.binding ?? { networkId: 1, changeAddressHex: vector.addressHex, stakeKeyHash: vector.stakeKeyHash, rewardAddresses: [] };
    update({ phase: "observed", error: null, observation: { binding, inputs: { complete: true, utxos: [] }, bindingObservedAt: active.now, rewardsObservedAt: active.now, inputsObservedAt: active.now, finalBindingObservedAt: active.now }, ...patch });
  }
  async function read(connect, id) {
    if (connect) update({ walletId: id, revision: state.revision + 1 }); acquire(); active.walletReads++;
    if (active.walletHold) await active.walletHold.promise;
    if (disposed || state.walletId === null) return;
    if (active.walletError) { update({ phase: "failed", error: active.walletError, observation: null, revision: state.revision + 1 }); return; }
    active.onRead?.(); observed();
  }
  const owner = { getState: () => state, hasCurrentHandle: () => state.phase === "observed", connect: id => read(true, id), recheck: () => read(false),
    acquire, observed, revision() { acquire(); update({ revision: state.revision + 1 }); observed(); }, update,
    subscribe(f) { listeners.add(f); return () => listeners.delete(f); }, attachBrowser() {},
    async requestSignature() { active.signatures++; throw new walletModule.WalletSignatureError("DECLINED"); },
    signatureReceipt() { throw Error("UNEXPECTED_RECEIPT"); },
    disconnect() { update({ phase: "disconnected", walletId: null, observation: null, revision: state.revision + 1 }); },
    dispose() { disposed = true; owner.disconnect(); listeners.clear(); }, listenerCount: () => listeners.size };
  return owner;
}
function syntheticCoordinator() {
  let stored = null, known = null, lost = false, invalid = false, unavailable = false, readable = true, failuresLeft = Infinity, generation = 0, event = null;
  const reads = [], events = [], identity = record => JSON.stringify({ ...record, stage: "prepared" });
  function read() {
    if (invalid) throw new coordinationModule.CoordinationError("RECORD");
    if (!readable) { unavailable = true; if (known) lost = true; reads.push({ unavailable: true, known: known?.txId ?? null }); if (--failuresLeft === 0) readable = true; throw new coordinationModule.CoordinationError("UNAVAILABLE"); }
    unavailable = false; let record = null;
    try { if (stored !== null) record = coordinationModule.parseRecoveryRecord(stored); }
    catch { invalid = true; if (known) lost = true; throw new coordinationModule.CoordinationError(known ? "LOST" : "RECORD"); }
    const transitions = { prepared: ["prepared", "submitting", "submitted", "unknown"], submitting: ["submitting", "submitted", "unknown"], submitted: ["submitted", "unknown"], unknown: ["unknown"] };
    if (known && (!record || identity(record) !== identity(known) || !transitions[known.stage].includes(record.stage))) lost = true;
    if (!lost && record) known = record;
    reads.push({ stored, known: known?.txId ?? null, lost, invalid });
    if (lost) throw new coordinationModule.CoordinationError("LOST");
  }
  function onStorage(e) {
    if (e.key !== coordinationModule.DELEGATION_RECORD_KEY && e.key !== null) return;
    const raw = e.newValue ?? e.oldValue;
    if (raw !== null) {
      try { const observed = coordinationModule.parseRecoveryRecord(raw); if (!known) known = observed; else if (identity(observed) !== identity(known)) lost = true; }
      catch { invalid = true; if (known) lost = true; }
    }
    if (known && (e.key === null || e.newValue === null)) lost = true;
    events.push({ ...e, known: known?.txId ?? null });
    try { read(); } catch { /* The real coordinator preserves its latches. */ }
  }
  window.addEventListener("storage", onStorage);
  const coordinator = { getState() {
    try { read(); } catch { /* Expose the actual latch priority. */ }
    return { status: lost ? "unknown" : unavailable ? "unavailable" : invalid ? "invalid" : known ? "pending" : "absent", txId: known?.txId ?? null, record: known, persisted: null };
  }, reads, events, event: () => event,
    pending() { const oldValue = stored; stored = coordinationModule.serializeRecoveryRecord({ schemaVersion: 1, networkId: 1, poolId: coordinationModule.DELEGATION_POOL_ID, txId: "ab".repeat(32), invalidHereafterSlot: vector.ttl, inputRefs: [vector.inputId + "#0"], createdAt: active.now, stage: "unknown" }); event = { oldValue, newValue: stored }; },
    remove() { const oldValue = stored; stored = null; event = { oldValue, newValue: null }; },
    removeKnown() { assert(known && (reads.some(r => r.known === known.txId) || events.some(e => e.known === known.txId)), "KNOWN_RECORD_OBSERVATION_WITNESS"); coordinator.remove(); },
    malformed() { const oldValue = stored; stored = "malformed"; event = { oldValue, newValue: stored }; },
    unavailable(count = Infinity) { readable = false; failuresLeft = count; }, readable() { readable = true; },
    async withNewOperation(callback) { if (active.newError) throw new coordinationModule.CoordinationError(active.newError); return callback({}); }, assertActive() {},
    async withRecoveryOperation(_id, callback) {
      if (active.statusHold) await active.statusHold.promise;
      if (active.statusError) throw new coordinationModule.CoordinationError(active.statusError); return callback({});
    }, beginStatus: () => ++generation, endStatus() {}, resolutionIssuer: () => () => { throw Error("UNEXPECTED_RESOLUTION"); },
    recoveryRecord() { return known; }, dispose() { window.removeEventListener("storage", onStorage); } };
  return coordinator;
}
function harness() {
  const h = active = { now: initialTime, nextTimer: 0, timers: new Map(), scheduled: [], fired: [], cleared: 0, refused: [], deferred: [], controllers: [], emitted: [], walletReads: 0, sources: 0, signatures: 0,
    result: () => assessment(), binding: null, onRead: null, frames: [], walletHold: null, walletError: null, statusHold: null, statusError: null, newError: null };
  h.owner = syntheticOwner(); h.coordinator = syntheticCoordinator();
  h.c = controller.createDelegationController("synthetic-not-a-credential"); h.controllers.push(h.c);
  h.unsubscribe = h.c.subscribe(() => { const view = h.c.getView(); h.emitted.push(view); h.frames.push({ view, ownerPhase: h.owner.getState().phase, ownerRevision: h.owner.getState().revision }); });
  h.fire = async delay => {
    const timer = [...h.timers].find(([, x]) => x.delay === delay); assert(timer, "ACTUAL_CALLBACK_REGISTERED_" + delay);
    const [id, task] = timer; h.timers.delete(id); h.now = Math.max(h.now, task.deadline); h.fired.push({ id, delay: task.delay, deadline: task.deadline }); task.callback(); await settle();
  };
  h.connect = async result => { if (result) h.result = () => result; await h.c.connect("synthetic"); await settle(); };
  h.holdSource = () => { const d = deferred(); h.result = () => d.promise; return d; };
  h.exact = () => { const v = h.c.getView(); return { phase: v.phase, message: v.message, failureReason: v.failureReason, canReassess: v.canReassess }; };
  h.grace = async expected => {
    const address = h.c.getView().stakeAddress; assert(address, "INITIAL_PERSONAL_PROJECTION"); h.owner.acquire(); h.now += 9999;
    assert.equal(h.c.getView().stakeAddress, address, "NONPERSONAL_UNDER_GRACE_ADDRESS_CONTINUITY"); assert.deepEqual(h.exact(), expected, "UNDER_GRACE_EXACT_STATE");
    await h.fire(10000); assert.equal(h.c.getView().stakeAddress, null, "EXPIRED_PROJECTION_REMOVED"); return address;
  };
  return h;
}
const cases = [];
function test(name, body, expectedRefused = 0) { assert(!cases.some(c => c.name === name)); cases.push({ name, body, expectedRefused }); }
test("outward-refusal-instrument", async () => { assert.throws(() => globalThis.fetch("https://refused.invalid"), /REFUSED_OUTWARD_fetch/); }, 1);
test("normal-two-acquisition-cycles", async h => {
  await h.connect(); const before = h.exact(), address = h.c.getView().stakeAddress, reads = h.sources;
  for (let i = 0; i < 2; i++) { h.owner.acquire(); h.now += 100; assert.equal(h.c.getView().stakeAddress, address); assert.deepEqual(h.exact(), before); h.owner.observed(); assert.deepEqual(h.exact(), before); }
  assert.equal(h.sources, reads, "REFRESH_ZERO_ASSESSMENTS");
});
for (const mode of ["ready", "already-EASY1", "unavailable"]) test("exact-grace-return-" + mode, async h => {
  await h.connect(mode === "unavailable" ? assessment("refused", "TRANSPORT") : assessment(mode)); const expected = h.exact(), reads = h.sources;
  await h.grace(expected); assert.equal(h.c.getView().phase, "waiting"); h.owner.observed();
  assert.deepEqual(h.exact(), expected, "EXACT_PERSONAL_PHASE_MESSAGE_REASON_RESTORED"); assert.equal(h.sources, reads, "GRACE_RETURN_ZERO_ASSESSMENTS");
});
for (const code of ["NO_FUNDS", "INELIGIBLE"]) test("hard-preservation-" + code, async h => {
  await h.connect(assessment("refused", code)); const expected = h.exact(); assert.equal(expected.phase, "refused"); assert.equal(expected.canReassess, false);
  await h.grace(expected); assert.deepEqual(h.exact(), expected, "HARD_REFUSAL_EXPIRY_EXACT"); h.owner.observed(); assert.deepEqual(h.exact(), expected, "HARD_REFUSAL_RETURN_EXACT");
});
test("guarded-source-stop-preservation", async h => {
  await h.connect(); h.result = () => assessment("refused", "TRANSPORT"); await h.c.prepare(); const expected = h.exact();
  assert.equal(expected.failureReason, "source:TRANSPORT"); assert.equal(expected.canReassess, false);
  await h.grace(expected); assert.deepEqual(h.exact(), expected, "GUARDED_REFUSAL_EXPIRY_EXACT"); h.owner.observed(); assert.deepEqual(h.exact(), expected, "GUARDED_REFUSAL_RETURN_EXACT");
});
test("signature-declined-preservation", async h => {
  await h.connect(); const preparing = h.c.prepare(); await settle(); assert.equal(h.c.getView().phase, "review", "REAL_BUILDER_REVIEW_REACHED");
  h.c.approve(h.c.getView().review); await preparing; assert.equal(h.signatures, 1); const expected = h.exact(); assert.equal(expected.failureReason, "signature:DECLINED");
  await h.grace(expected); assert.deepEqual(h.exact(), expected, "SIGNATURE_REFUSAL_EXPIRY_EXACT"); h.owner.observed(); assert.deepEqual(h.exact(), expected, "SIGNATURE_REFUSAL_RETURN_EXACT");
});
test("armed-ready-current-refusal-at-expiry", async h => {
  await h.connect(); h.owner.acquire(); h.newError = "BUSY"; await h.c.prepare(); const expected = h.exact(); assert.equal(expected.failureReason, "coordination:BUSY");
  await h.fire(10000); assert.deepEqual(h.exact(), expected, "CURRENT_REFUSAL_AT_EXPIRY_PRESERVED"); h.owner.observed(); assert.deepEqual(h.exact(), expected);
});
for (const action of ["cancel", "disconnect", "revision", "connect-review"]) test("snapshot-invalidated-" + action, async h => {
  await h.connect(); h.owner.acquire(); await h.fire(10000); assert.equal(h.c.getView().phase, "waiting");
  if (action === "cancel") h.c.cancel();
  else if (action === "disconnect") h.c.disconnect();
  else if (action === "revision") h.owner.revision();
  else { await h.c.connect("successor"); void h.c.prepare(); await settle(); assert.equal(h.c.getView().phase, "review"); }
  const expected = h.exact(); h.owner.observed(); assert.deepEqual(h.exact(), expected, "LATER_STATE_CANNOT_REVIVE_SNAPSHOT");
});
for (const [name, error] of [["changed", "LOST"], ["check-later", "BUSY"]]) test("result-status-revision-" + name, async h => {
  await h.connect(); h.result = () => assessment("refused", "TRANSPORT"); await h.c.prepare();
  h.coordinator.pending(); h.statusHold = deferred(); h.statusError = error; await h.c.checkStatus(); await settle(); assert(h.c.getView().statusRunning);
  h.owner.revision(); h.coordinator.removeKnown(); knownLoss(h); h.statusHold.release(); await settle(); assert.equal(h.c.getView().phase, name, "PUBLIC_STATUS_RESULT_REACHED");
  const expected = h.exact(); await h.grace(expected); assert.deepEqual(h.exact(), expected, "RESULT_EXPIRY_EXACT"); h.owner.observed(); assert.deepEqual(h.exact(), expected, "RESULT_RETURN_EXACT");
  h.owner.acquire(); h.owner.observed(); assert.deepEqual(h.exact(), expected, "RESULT_NEXT_REFRESH_EXACT");
});
for (const kind of ["connect", "deliberate"]) for (const mode of ["callback-present", "callback-absent", "passed-without-callback", "restart"]) test(kind + "-replacement-" + mode, async h => {
  if (kind === "deliberate") await h.connect(assessment("refused", "TRANSPORT"));
  const d = h.holdSource(), pending = kind === "connect" ? h.c.connect("synthetic") : h.c.reassess(); await settle(); const before = h.sources;
  assert.equal(h.c.getView().phase, "assessing", "SOURCE_STAGE_REACHED");
  if (mode.startsWith("callback")) { await h.fire(35000); if (mode === "callback-absent") h.owner.acquire(); else h.owner.observed(); }
  else { h.owner.observed(); if (mode === "passed-without-callback") h.now += 35001; }
  h.result = () => assessment("already-EASY1"); d.release(assessment()); await pending; await settle();
  if (mode === "restart") { assert.equal(h.c.getView().phase, "already-EASY1", "OWNED_REPLACEMENT_RESTART"); assert.equal(h.sources, before + 1); }
  else {
    assert.equal(h.c.getView().phase, mode === "callback-absent" ? "waiting" : "unavailable", "EXPIRED_REPLACEMENT_SHARED_FALLBACK");
    assert.equal(h.c.getView().failureReason, null, "REPLACEMENT_NOT_WALLET_FAILURE"); assert.equal(h.sources, before, "EXPIRED_NO_RESTART");
    if (mode === "callback-absent") { assert.equal(h.c.getView().canReassess, false); h.owner.observed(); }
    assert.equal(h.c.getView().canReassess, true, "FALLBACK_OBSERVATION_ACTIONABLE");
  }
});
test("genuine-provider-refusal-no-restart", async h => {
  await h.connect(assessment("refused", "TRANSPORT")); const before = h.sources; await h.c.reassess();
  assert.equal(h.sources, before + 1); assert.equal(h.c.getView().phase, "refused"); assert.equal(h.c.getView().failureReason, "source:TRANSPORT"); assert.equal(h.c.getView().canReassess, false);
});
for (const error of ["REFUSED", "UNSUPPORTED"]) test("genuine-connect-" + error, async h => {
  h.walletError = error; await h.connect(); assert.equal(h.c.getView().phase, "refused"); assert.equal(h.c.getView().failureReason, "wallet:" + error); assert.equal(h.sources, 0);
});
test("genuine-owner-failed", async h => { await h.connect(); h.owner.update({ phase: "failed", observation: null, error: "REFUSED", revision: 2 }); assert.equal(h.c.getView().phase, "refused"); assert.equal(h.c.getView().message, "The wallet changed or became unavailable. Reconnect to assess again."); });
for (const kind of ["connect", "deliberate"]) for (const stage of ["wallet", "source"]) test(kind + "-disconnect-" + stage, async h => {
  if (kind === "deliberate") await h.connect(assessment("refused", "TRANSPORT"));
  const d = stage === "wallet" ? h.walletHold = deferred() : h.holdSource();
  const pending = kind === "connect" ? h.c.connect("synthetic") : h.c.reassess(); await settle();
  const offset = h.emitted.length; h.c.disconnect(); const v = h.c.getView();
  assert.equal(v.failureReason, "stop:cancel-" + (stage === "wallet" ? "open" : "idle"), "DISCONNECT_PRESERVES_OWNED_STOP_REASON");
  assert.equal(v.walletDisconnected, true, "DISCONNECT_LINE_FLAG"); assert.equal(v.walletId, null);
  assert(!h.emitted.slice(offset).some(v => v.phase === "unavailable" || v.message === "Not available"), "DISCONNECT_NO_TRANSIENT_POLICY");
  const expected = h.exact(); d.release(assessment()); await pending; await settle(); assert.deepEqual(h.exact(), expected, "DISCONNECTED_LATE_REPLY_CANNOT_PUBLISH");
});
for (const action of ["cancel", "dispose"]) test("late-source-cleanup-" + action, async h => {
  const d = h.holdSource(), pending = h.c.connect("synthetic"); await settle(); h.c[action](); const expected = h.exact(), emitted = h.emitted.length;
  d.release(assessment()); await pending; await settle(); assert.deepEqual(h.exact(), expected, "CANCELLED_LATE_REPLY_CANNOT_PUBLISH");
  if (action === "dispose") assert.equal(h.emitted.length, emitted, "DISPOSED_NO_LATE_EMIT");
});
function relevantStorage(payload = active.coordinator.event() ?? { oldValue: null, newValue: null }) { window.dispatchEvent({ type: "storage", key: coordinationModule.DELEGATION_RECORD_KEY, ...payload }); }
function bindCredential(h, credential) { h.binding = { networkId: 1, changeAddressHex: vector.addressHex.slice(0, 58) + credential, stakeKeyHash: credential, rewardAddresses: [] }; }
function knownLoss(h) {
  const recovery = h.coordinator.getState(); assert.equal(recovery.status, "unknown", "KNOWN_REMOVAL_STICKY_UNKNOWN");
  assert.equal(recovery.txId, "ab".repeat(32), "KNOWN_REMOVAL_ID_RETAINED"); assert(recovery.record, "KNOWN_REMOVAL_RECORD_RETAINED");
  assert.equal(h.c.getView().canReassess, false, "KNOWN_REMOVAL_NO_ACTION");
}
function policyView(h, action, label) {
  const v = h.c.getView(); assert.equal(v.phase, "unavailable", label); assert.equal(v.message, "Not available", label + "_MESSAGE");
  assert.equal(v.failureReason, null, label + "_REASON"); assert.equal(v.stakeBalance, null, label + "_BALANCE"); assert.equal(v.stakingStatus, null, label + "_STATUS");
  assert.equal(v.canReassess, action, label + "_ACTION");
}
function observedPolicyFrames(h, offset, credential, action = false) {
  const frames = h.frames.slice(offset), observed = frames.filter(f => f.ownerPhase === "observed"); assert(observed.length > 0, "PENDING_OBSERVED_SUCCESSOR_REACHED");
  for (const f of frames) {
    if (f.ownerPhase === "acquiring" && f.ownerRevision === h.owner.getState().revision) assert.equal(f.view.stakeAddress, null, "ACQUIRING_NO_NEW_CREDENTIAL_ATTRIBUTION");
    else if (f.ownerPhase === "observed") {
      assert.equal(f.view.account, credential, "PENDING_CURRENT_CREDENTIAL"); assert.equal(f.view.stakeAddress, raw.stakeBech32(credential), "PENDING_CURRENT_ADDRESS");
      assert.equal(f.view.phase, "unavailable", "PENDING_NO_STALE_PERSONAL_PHASE"); assert.equal(f.view.message, "Not available", "PENDING_NO_STALE_PERSONAL_MESSAGE");
      assert.equal(f.view.failureReason, null); assert.equal(f.view.stakingStatus, null); assert.equal(f.view.stakeBalance, null); assert.equal(f.view.canReassess, action);
    }
  }
}
for (const [name, initial, changed] of [["pending-revision-EASY1-changed", "already-EASY1", true], ["pending-revision-ready-same", "ready", false]]) test(name, async h => {
  await h.connect(assessment(initial)); const sources = h.sources, reads = h.walletReads; h.coordinator.pending(); relevantStorage();
  const credential = changed ? "22".repeat(28) : vector.stakeKeyHash; if (changed) bindCredential(h, credential);
  const offset = h.frames.length; h.owner.revision(); observedPolicyFrames(h, offset, credential); policyView(h, false, "PENDING_POLICY_CURRENT");
  h.coordinator.removeKnown(); knownLoss(h); relevantStorage(); policyView(h, false, "PENDING_REMOVAL_UNKNOWN_DISABLED"); knownLoss(h);
  assert.equal(h.sources, sources, "PENDING_ZERO_ASSESSMENTS"); assert.equal(h.walletReads, reads, "PENDING_ZERO_WALLET_READS");
});
test("pending-policy-clear-during-acquisition", async h => {
  await h.connect(); h.coordinator.pending(); h.owner.revision(); policyView(h, false, "PENDING_POLICY_BEFORE_ACQUISITION");
  const sources = h.sources, reads = h.walletReads; h.owner.acquire(); h.coordinator.removeKnown(); knownLoss(h); relevantStorage(); assert.equal(h.c.getView().phase, "waiting");
  h.owner.observed(); policyView(h, false, "PENDING_REMOVAL_OBSERVED_DISABLED"); knownLoss(h); assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
test("pending-revision-from-grace-waiting", async h => {
  await h.connect(); h.owner.acquire(); await h.fire(10000); assert.equal(h.c.getView().phase, "waiting");
  const sources = h.sources, reads = h.walletReads; h.coordinator.pending(); bindCredential(h, "22".repeat(28));
  const offset = h.frames.length; h.owner.revision(); observedPolicyFrames(h, offset, "22".repeat(28)); policyView(h, false, "GRACE_WAITING_PENDING_SUCCESSOR_POLICY");
  h.coordinator.removeKnown(); knownLoss(h); relevantStorage(); policyView(h, false, "GRACE_WAITING_REMOVAL_DISABLED"); knownLoss(h); assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
test("absent-revision-changed-reconciles", async h => {
  await h.connect(assessment("already-EASY1")); const sources = h.sources, reads = h.walletReads; bindCredential(h, "22".repeat(28));
  const offset = h.emitted.length; h.result = () => assessment(); h.owner.revision(); await settle(); const v = h.c.getView();
  assert.equal(h.emitted.slice(offset).filter(v => v.phase === "reconciling").length, 1, "ABSENT_CHANGED_ONE_AUTOMATIC_GROUP");
  assert.equal(h.sources, sources + 1, "ABSENT_CHANGED_ONE_AUTOMATIC_SOURCE"); assert.equal(h.walletReads, reads, "AUTOMATIC_NO_WALLET_RECHECK");
  assert.equal(v.account, "22".repeat(28)); assert.equal(v.stakeAddress, raw.stakeBech32("22".repeat(28))); assert.equal(v.phase, "ready", "ABSENT_CHANGED_CURRENT_SUMMARY");
  assert.equal(v.stakingStatus, "undelegated"); assert.equal(v.stakeBalance, "100000000"); h.owner.acquire(); h.owner.observed(); await settle(); assert.equal(h.sources, sources + 1, "ONE_ACCEPTED_REVISION_COMPLETION");
});
test("exact-grace-return-outdated-policy", async h => {
  await h.connect(); h.owner.revision(); policyView(h, true, "OUTDATED_POLICY_REACHED"); const expected = h.exact(), sources = h.sources;
  await h.grace(expected); h.owner.observed(); assert.deepEqual(h.exact(), expected, "EXACT_OUTDATED_SNAPSHOT_RESTORED"); assert.equal(h.sources, sources);
});
test("previous-retired-deliberate-revision-cancel-refresh", async h => {
  await h.connect(assessment("refused", "TRANSPORT")); h.onRead = () => h.owner.revision(); const d = h.holdSource(), pending = h.c.reassess(); await settle();
  assert.equal(h.c.getView().phase, "assessing"); h.c.cancel(); const expected = h.exact(); assert.equal(expected.failureReason, "stop:cancel-idle");
  d.release(assessment()); await pending; h.onRead = null; h.owner.acquire(); h.owner.observed();
  assert.deepEqual(h.exact(), expected, "BUSY_RETIRED_PREVIOUS_CANNOT_OVERWRITE_STOP");
});
test("snapshot-invalidated-storage-reentry", async h => {
  await h.connect(assessment("refused", "TRANSPORT")); const sources = h.sources; assert.equal(h.c.getView().failureReason, "source:TRANSPORT");
  h.owner.acquire(); await h.fire(10000); relevantStorage(); assert.equal(h.c.getView().phase, "waiting"); assert.equal(h.c.getView().failureReason, null);
  h.owner.observed(); policyView(h, true, "STORAGE_REENTRY_OUTDATED_NULL_REASON"); assert.equal(h.sources, sources);
});
for (const code of ["NO_FUNDS", "INELIGIBLE"]) test("pending-revision-hard-" + code, async h => {
  await h.connect(assessment("refused", code)); const expected = h.exact(), sources = h.sources, reads = h.walletReads;
  h.coordinator.pending(); h.owner.revision(); assert.deepEqual(h.exact(), expected, "PENDING_HARD_EXACT"); h.coordinator.removeKnown(); knownLoss(h); relevantStorage();
  assert.deepEqual(h.exact(), expected, "PENDING_CLEAR_HARD_EXACT"); assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
for (const mode of ["guarded-source-stop", "stop"]) test("pending-revision-" + mode, async h => {
  await h.connect(); if (mode === "stop") h.c.cancel(); else { h.result = () => assessment("refused", "TRANSPORT"); await h.c.prepare(); }
  const expected = h.exact(), sources = h.sources, reads = h.walletReads; assert.equal(expected.phase, "refused"); assert.equal(expected.canReassess, false);
  h.coordinator.pending(); h.owner.revision(); assert.deepEqual(h.exact(), expected, "PENDING_GUARDED_STOP_EXACT"); h.coordinator.removeKnown(); knownLoss(h); relevantStorage();
  assert.deepEqual(h.exact(), expected, "PENDING_CLEAR_GUARDED_STOP_EXACT"); assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
for (const [name, error] of [["changed", "LOST"], ["check-later", "BUSY"]]) test("pending-revision-result-" + name, async h => {
  await h.connect(); h.result = () => assessment("refused", "TRANSPORT"); await h.c.prepare(); h.coordinator.pending(); h.statusError = error;
  await h.c.checkStatus(); await settle(); assert.equal(h.c.getView().phase, name); const expected = h.exact(), sources = h.sources, reads = h.walletReads;
  h.owner.revision(); assert.deepEqual(h.exact(), expected, "PENDING_RESULT_EXACT"); h.coordinator.removeKnown(); knownLoss(h); relevantStorage(); assert.deepEqual(h.exact(), expected, "PENDING_CLEAR_RESULT_EXACT");
  assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
// These fixture checks pin observation timing, independently of controller policy.
test("coordinator-write-removal-before-observation", async h => {
  h.coordinator.pending(); const payload = h.coordinator.event().newValue; h.coordinator.remove();
  assert.equal(h.coordinator.getState().status, "absent", "UNOBSERVED_WRITE_REMOVAL_ABSENT");
  relevantStorage({ oldValue: payload, newValue: null }); knownLoss(h);
});
test("coordinator-read-known-sticky-loss", async h => {
  h.coordinator.pending(); assert.equal(h.coordinator.getState().status, "pending"); h.coordinator.removeKnown(); knownLoss(h);
  h.coordinator.pending(); relevantStorage(); knownLoss(h);
});
test("coordinator-invalid-sticky", async h => {
  h.coordinator.malformed(); assert.equal(h.coordinator.getState().status, "invalid"); h.coordinator.pending();
  assert.equal(h.coordinator.getState().status, "invalid", "INVALID_READ_STICKY_BEFORE_VALID_EVENT");
  relevantStorage(); assert.equal(h.coordinator.getState().status, "invalid", "INVALID_EVENT_CANNOT_RESET_LATCH");
});
for (const grace of [false, true]) test("absent-revision-guarded-easy1-" + (grace ? "grace-waiting-same" : "same"), async h => {
  await h.connect(); h.result = () => assessment("already-EASY1"); await h.c.prepare();
  assert.equal(h.c.getView().phase, "already-EASY1", "LOCKED_FRESH_EASY1_REACHED"); assert.equal(h.c.getView().review, null); assert.equal(h.signatures, 0);
  if (grace) { await h.grace(h.exact()); assert.equal(h.c.getView().phase, "waiting"); }
  const sources = h.sources, reads = h.walletReads, offset = h.frames.length; h.owner.revision();
  observedPolicyFrames(h, offset, vector.stakeKeyHash, true); policyView(h, true, "GUARDED_PERSONAL_REVISION_POLICY");
  assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
test("absent-revision-guarded-reconciling-same", async h => {
  await h.connect(); h.result = () => assessment("refused", "TRANSPORT"); await h.c.prepare();
  const d = h.holdSource(); bindCredential(h, "22".repeat(28)); h.owner.revision(); await settle(); assert.equal(h.c.getView().phase, "reconciling");
  const sources = h.sources, reads = h.walletReads, offset = h.frames.length; h.owner.revision(); observedPolicyFrames(h, offset, "22".repeat(28), true);
  policyView(h, true, "ORPHAN_GUARDED_RECONCILE_POLICY"); const expected = h.exact(); d.release(assessment()); await settle();
  assert.deepEqual(h.exact(), expected, "OBSOLETE_RECONCILE_CANNOT_PUBLISH"); assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
for (const mode of ["guarded-source-stop", "stop", "PARAMETERS", "deliberate-NO_FUNDS", "deliberate-INELIGIBLE"]) test("absent-two-revisions-refused-" + mode, async h => {
  if (mode.startsWith("deliberate-")) { await h.connect(assessment("refused", "TRANSPORT")); h.result = () => assessment("refused", mode.slice(11)); await h.c.reassess(); }
  else if (mode === "PARAMETERS") await h.connect(assessment("refused", mode));
  else { await h.connect(); if (mode === "stop") h.c.cancel(); else { h.result = () => assessment("refused", "TRANSPORT"); await h.c.prepare(); } }
  const expected = h.exact(), sources = h.sources, reads = h.walletReads; assert.equal(expected.phase, "refused");
  for (let i = 0; i < 2; i++) { const offset = h.frames.length; h.owner.revision(); assert.deepEqual(h.exact(), expected, "EXACT_REFUSAL_TWO_REVISIONS");
    for (const f of h.frames.slice(offset).filter(f => f.ownerPhase === "observed")) assert.deepEqual({ phase: f.view.phase, message: f.view.message, failureReason: f.view.failureReason, canReassess: f.view.canReassess }, expected, "EVERY_REFUSAL_FRAME_EXACT"); }
  assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
for (const code of ["NO_FUNDS", "INELIGIBLE"]) test("absent-passive-hard-policy-neighbor-" + code, async h => {
  await h.connect(assessment("refused", code)); const sources = h.sources, reads = h.walletReads; h.owner.revision();
  policyView(h, true, "PASSIVE_HARD_NEW_REVISION_POLICY"); assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
function blockRecovery(h, mode) {
  if (mode === "unknown") { h.coordinator.pending(); assert.equal(h.coordinator.getState().status, "pending"); h.coordinator.removeKnown(); knownLoss(h); }
  else if (mode === "invalid") h.coordinator.malformed(); else h.coordinator.unavailable();
  assert.equal(h.coordinator.getState().status, mode, "RECOVERY_STATUS_REACHED");
}
for (const mode of ["unknown", "invalid", "unavailable"]) for (const changed of [false, true]) test("blocked-revision-" + mode + (changed ? "-changed" : "-same"), async h => {
  await h.connect(assessment("already-EASY1")); blockRecovery(h, mode);
  const credential = changed ? "22".repeat(28) : vector.stakeKeyHash; if (changed) bindCredential(h, credential);
  const sources = h.sources, reads = h.walletReads, offset = h.frames.length; h.owner.revision(); observedPolicyFrames(h, offset, credential);
  policyView(h, false, "BLOCKED_REVISION_NEUTRAL"); relevantStorage(); policyView(h, false, "BLOCKED_EVENT_RETAINS_NEUTRAL");
  assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
for (const mode of ["unknown", "invalid", "unavailable"]) test("blocked-waiting-without-previous-" + mode, async h => {
  await h.connect(assessment("refused", "TRANSPORT")); blockRecovery(h, mode); const sources = h.sources, reads = h.walletReads;
  h.owner.acquire(); relevantStorage(); assert.equal(h.c.getView().phase, "waiting", "BLOCKED_ACQUIRING_POLICY_WAITING");
  const offset = h.frames.length; h.owner.observed(); observedPolicyFrames(h, offset, vector.stakeKeyHash); policyView(h, false, "BLOCKED_WAITING_CURRENT_NEUTRAL");
  if (mode === "unavailable") { h.coordinator.readable(); assert.equal(h.coordinator.getState().status, "absent"); h.owner.acquire(); h.owner.observed(); policyView(h, true, "AVAILABLE_NEXT_PLAIN_REFRESH_ACTION"); }
  else assert.equal(h.coordinator.getState().status, mode, "BLOCKED_LATCH_REMAINS");
  assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
test("quiet-unavailable-plain-refresh-recovery", async h => {
  await h.connect(assessment("refused", "TRANSPORT")); const sources = h.sources, reads = h.walletReads;
  h.coordinator.unavailable(); relevantStorage(); policyView(h, false, "UNAVAILABLE_DISABLED_OUTDATED_MARKER");
  const emitted = h.emitted.length; h.coordinator.readable(); assert.equal(h.coordinator.getState().status, "absent"); assert.equal(h.emitted.length, emitted, "AVAILABILITY_DOES_NOT_EMIT_STORAGE");
  h.owner.acquire(); h.owner.observed(); policyView(h, true, "RECOVERED_NEXT_OWNER_EMIT_ACTION"); assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
test("unavailable-policy-clear-during-acquisition", async h => {
  await h.connect(); h.coordinator.unavailable(); h.owner.revision(); policyView(h, false, "UNAVAILABLE_REVISION_CLEARS_ACCEPTED");
  const sources = h.sources, reads = h.walletReads; h.owner.acquire(); h.coordinator.readable(); assert.equal(h.coordinator.getState().status, "absent");
  relevantStorage(); assert.equal(h.c.getView().phase, "waiting", "ABSENT_RETURN_WAITING_WITHOUT_OBSERVATION");
  h.owner.observed(); policyView(h, true, "ABSENT_RETURN_UNCONDITIONAL_POLICY"); assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
test("quiet-pending-event-revision-known-removal", async h => {
  await h.connect(assessment("refused", "TRANSPORT")); const sources = h.sources, reads = h.walletReads;
  h.coordinator.pending(); relevantStorage(); assert.equal(h.c.getView().phase, "other-pending", "QUIET_PENDING_EVENT_PRIORITY");
  h.owner.revision(); assert.equal(h.c.getView().phase, "other-pending"); h.coordinator.removeKnown(); relevantStorage(); knownLoss(h);
  assert.equal(h.c.getView().phase, "changed", "KNOWN_PENDING_REMOVAL_CHANGED"); assert.equal(h.c.getView().message, "This operation's saved status changed in another tab of this browser. Keep the transaction ID and check it in your wallet or a chain explorer.");
  assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
async function heldAccount(h, kind) {
  if (kind === "deliberate") await h.connect(assessment("refused", "TRANSPORT"));
  else if (kind === "automatic") await h.connect();
  const d = h.holdSource(); let pending;
  if (kind === "connect") pending = h.c.connect("synthetic");
  else if (kind === "deliberate") pending = h.c.reassess();
  else { bindCredential(h, "22".repeat(28)); h.owner.revision(); }
  await settle(); assert.equal(h.c.getView().phase, kind === "automatic" ? "reconciling" : "assessing", "HELD_ACCOUNT_SOURCE_REACHED");
  return { d, pending, sources: h.sources, reads: h.walletReads };
}
for (const kind of ["connect", "deliberate", "automatic"]) test("pre-event-pending-" + kind, async h => {
  const held = await heldAccount(h, kind); h.coordinator.pending(); assert.equal(h.coordinator.getState().status, "pending", "PENDING_READ_BEFORE_EVENT");
  const offset = h.frames.length; held.d.release(assessment()); await held.pending; await settle();
  assert.equal(h.c.getView().phase, "other-pending", "OWNED_BUSY_FINALLY_PENDING_SETTLED"); assert.equal(h.c.getView().review, null); assert.equal(h.signatures, 0);
  for (const f of h.frames.slice(offset).filter(f => f.ownerPhase === "observed")) { assert.equal(f.view.phase, "other-pending", "EVERY_FINALLY_FRAME_PENDING"); assert.equal(f.view.review, null); assert.equal(f.view.canReassess, false); }
  relevantStorage(); assert.equal(h.c.getView().phase, "other-pending", "LATE_PENDING_EVENT_GUIDANCE"); h.coordinator.removeKnown(); relevantStorage(); knownLoss(h);
  assert.equal(h.c.getView().phase, "changed", "PRE_EVENT_PENDING_REMOVAL_CHANGED"); assert.equal(h.sources, held.sources); assert.equal(h.walletReads, held.reads);
});
for (const kind of ["connect", "deliberate", "automatic"]) test("transient-unavailable-before-finally-" + kind, async h => {
  const held = await heldAccount(h, kind); const start = h.coordinator.reads.length;
  // The three authority reads (stage, caller, fallback) fail; storage recovers before finally.
  const offset = h.frames.length; h.coordinator.unavailable(3); held.d.release(assessment()); await held.pending; await settle();
  policyView(h, true, "RECOVERED_BUSY_FINALLY_SETTLED"); assert.equal(h.coordinator.reads.slice(start).filter(r => r.unavailable).length, 3, "THREE_TRANSIENT_STORAGE_FAILURES");
  for (const f of h.frames.slice(offset).filter(f => f.ownerPhase === "observed")) { assert.equal(f.view.phase, "unavailable", "EVERY_RECOVERED_FINALLY_FRAME_POLICY"); assert.equal(f.view.message, "Not available"); assert.equal(f.view.review, null); assert.equal(f.view.failureReason, null); }
  assert.equal(h.coordinator.getState().status, "absent"); assert.equal(h.sources, held.sources); assert.equal(h.walletReads, held.reads); assert.equal(h.signatures, 0);
});
for (const kind of ["automatic", "deliberate"]) for (const mode of ["pending", "unavailable"]) test("blocked-revision-orphan-" + (kind === "automatic" ? "reconciling" : "assessing") + "-" + mode, async h => {
  const held = await heldAccount(h, kind); if (mode === "pending") { h.coordinator.pending(); assert.equal(h.coordinator.getState().status, "pending"); } else h.coordinator.unavailable();
  const credential = h.owner.getState().observation.binding.stakeKeyHash, offset = h.frames.length; h.owner.revision(); observedPolicyFrames(h, offset, credential);
  policyView(h, false, "BLOCKED_SOURCE_REVISION_ORPHAN_SETTLED"); const expected = h.exact(); held.d.release(assessment()); await held.pending; await settle();
  assert.deepEqual(h.exact(), expected, "OLD_INVALIDATED_WORK_CANNOT_PUBLISH"); relevantStorage();
  if (mode === "pending") {
    const v = h.c.getView(); assert.equal(v.phase, "other-pending", "ORPHAN_LATE_PENDING_EVENT_GUIDANCE");
    assert.equal(v.message, "Another delegation from this browser is pending. Keep its transaction ID and check its status.");
    assert.equal(v.txId, "ab".repeat(32), "ORPHAN_PENDING_ID_RETAINED"); assert.equal(v.canReassess, false);
  }
  else assert.deepEqual(h.exact(), expected, "ORPHAN_LATE_UNAVAILABLE_EVENT_STABLE");
  assert.equal(h.c.getView().review, null); assert.equal(h.signatures, 0); assert.equal(h.sources, held.sources); assert.equal(h.walletReads, held.reads);
});
test("post-show-deliberate-ready-pending-negative", async h => {
  await h.connect(assessment("refused", "TRANSPORT")); h.result = () => assessment(); let introduced = false;
  const unsubscribe = h.c.subscribe(() => { if (!introduced && h.c.getView().phase === "ready") { introduced = true; h.coordinator.pending(); } });
  try { await h.c.reassess(); await settle(); assert(introduced, "POST_SHOW_PENDING_INTRODUCED");
    assert.equal(h.c.getView().phase, "ready", "NONBUSY_POST_SHOW_READY_PRESERVED"); assert.equal(h.c.getView().review, null, "POST_SHOW_NO_PREPARE_REVIEW");
    assert.equal(h.c.getView().canReassess, false); assert.equal(h.c.getView().recovery.status, "pending"); assert.equal(h.signatures, 0);
  } finally { unsubscribe(); }
});
test("late-old-work-cannot-settle-successor", async h => {
  const old = await heldAccount(h, "automatic"), next = h.holdSource(), connecting = h.c.connect("successor"); await settle();
  assert.equal(h.c.getView().phase, "assessing", "SUCCESSOR_BUSY_OWNED"); const expected = h.exact();
  old.d.release(assessment()); await settle(); assert.deepEqual(h.exact(), expected, "OLD_FINALLY_CANNOT_SETTLE_SUCCESSOR");
  next.release(assessment()); await connecting; assert.equal(h.c.getView().phase, "ready", "SUCCESSOR_PUBLISHES_HEALTHY");
});
async function main() {
  assert.equal(process.version, "v24.22.1");
  const report = { registered: cases.map(c => c.name), executed: [], passed: [], failed: [], cases: [], overriddenModules: ["wallet-session", "chain-context", "coordination"], evidenceScope: "Controller UI-state transitions at controlled callbacks; no wallet/provider/ledger/financial/wall-time proof." };
  console.log("CONTROLLER_MANIFEST " + JSON.stringify(cases.map(({ name, expectedRefused }) => ({ name, expectedRefused }))));
  try {
    replace(Date, "now", { value: () => active?.now ?? initialTime, writable: true });
    replace(globalThis, "fetch", { value: () => refused("fetch"), writable: true });
    for (const name of ["WebSocket", "EventSource", "XMLHttpRequest"]) replace(globalThis, name, { value: function () { refused(name); }, writable: true });
    for (const name of ["cardano", "localStorage", "sessionStorage"]) replace(globalThis, name, { get: () => refused(name) });
    const window = eventTarget(), document = eventTarget(); window.location = { origin: "http://controller.invalid" }; window.fetch = () => refused("window.fetch");
    for (const name of ["cardano", "localStorage", "sessionStorage"]) Object.defineProperty(window, name, { get: () => refused("window." + name) });
    replace(globalThis, "window", { value: window, writable: true }); replace(globalThis, "document", { value: document, writable: true });
    replace(globalThis, "navigator", { get: () => refused("navigator") });
    for (const module of [require("node:net"), require("node:tls"), require("node:http"), require("node:https"), require("node:dgram")]) for (const method of ["connect", "createConnection", "request", "get", "createSocket"]) if (typeof module[method] === "function") {
      const descriptor = Object.getOwnPropertyDescriptor(module, method); Object.defineProperty(module, method, { ...descriptor, value: () => refused("socket." + method) }); socketRestores.push(() => Object.defineProperty(module, method, descriptor));
    }
    walletModule = load("wallet-session", true); coordinationModule = load("coordination", true); load("chain-context", true);
    overrides.set("wallet-session", actual => ({ ...actual, createWalletSession: () => active.owner }));
    overrides.set("coordination", actual => ({ ...actual, createDelegationCoordinator: () => active.coordinator }));
    overrides.set("chain-context", actual => ({ ...actual, assessChainContext: (...args) => { active.sources++; return active.result(...args); } }));
    controller = load("controller"); raw = load("source-cbor"); messages = load("messages");
    assert.equal(typeof raw.stakeBech32, "function"); assert.equal(typeof messages.failureMessage, "function");
    for (const entry of cases) {
      const stop = process.argv.indexOf("--stop-intent"); if (stop !== -1) assert(!fs.existsSync(process.argv[stop + 1]), "STOP_BEFORE_CONTROLLER_CASE");
      report.executed.push(entry.name); const h = harness(); let failure = null;
      try { await settle(); await entry.body(h); } catch (error) { failure = { name: error.name, message: error.message, stack: error.stack }; }
      finally {
        try {
          for (const d of h.deferred) d.release(assessment("refused", "CANCELLED")); await settle(); h.unsubscribe(); for (const c of h.controllers) c.dispose(); await settle();
          assert.equal(h.refused.length, entry.expectedRefused, "EXACT_EXPECTED_REFUSED_OUTWARD_COUNT");
          assert.equal(h.owner.listenerCount(), 0, "OWNER_LISTENERS_RELEASED"); assert.equal(window.count(), 0, "WINDOW_LISTENERS_RELEASED"); assert.equal(document.count(), 0, "DOCUMENT_LISTENERS_RELEASED");
          assert.equal(h.timers.size, 0, "ALL_ACTUAL_CALLBACKS_RELEASED"); assert(h.deferred.every(d => d.done), "ALL_DEFERRED_RELEASED");
        } catch (error) { failure ??= { name: error.name, message: error.message, stack: error.stack }; }
      }
      const result = { name: entry.name, passed: failure === null, failure, expectedRefused: entry.expectedRefused, actualRefused: h.refused.length, sources: h.sources, signatures: h.signatures,
        timers: { scheduled: h.scheduled, fired: h.fired, cleared: h.cleared, remaining: h.timers.size }, recoveryReads: h.coordinator.reads, recoveryEvents: h.coordinator.events,
        cleanup: { deferredReleased: h.deferred.every(d => d.done), ownerListeners: h.owner.listenerCount(), windowListeners: window.count(), documentListeners: document.count() } };
      result.identity = { controllerSHA256: modules.get(path.join(source, "controller.ts")).sourceSHA256, testSHA256: sha(fs.readFileSync(__filename)),
        loaderSHA256: sha(fs.readFileSync(path.join(__dirname, "lib/load-delegation-source.cjs"))), lockSHA256: sha(fs.readFileSync(path.join(root, "package-lock.json"))),
        production: [...modules].map(([file, m]) => ({ file: path.relative(root, file), sourceSHA256: m.sourceSHA256, compiledSHA256: m.compiledSHA256 })) };
      report.cases.push(result); report[failure ? "failed" : "passed"].push(entry.name); console.log((failure ? "FAIL " : "PASS ") + entry.name + (failure ? " " + failure.message : "")); active = undefined;
    }
    assert(report.executed.length > 0); assert.deepEqual(report.executed, report.registered, "EXACT_EXECUTED_CASE_MANIFEST"); assert.equal(outward, report.cases.reduce((n, c) => n + c.expectedRefused, 0), "TOTAL_EXPECTED_OUTWARD");
    report.identity = { node: process.version, testSHA256: sha(fs.readFileSync(__filename)), loaderSHA256: sha(fs.readFileSync(path.join(__dirname, "lib/load-delegation-source.cjs"))),
      lockSHA256: sha(fs.readFileSync(path.join(root, "package-lock.json"))), fixtureSHA256: sha(fs.readFileSync(path.join(__dirname, "fixtures/stake-builder.json"))),
      production: [...modules].map(([file, m]) => { assert.match(m.sourceSHA256, /^[0-9a-f]{64}$/); assert.match(m.compiledSHA256, /^[0-9a-f]{64}$/); return { file: path.relative(root, file), sourceSHA256: m.sourceSHA256, compiledSHA256: m.compiledSHA256 }; }), publicImports: [...publicImports].map(([id, identity]) => ({ id, ...identity })) };
    report.outward = outward; report.counts = { registered: report.registered.length, executed: report.executed.length, passed: report.passed.length, failed: report.failed.length };
    if (report.failed.length) process.exitCode = 1;
  } finally {
    socketRestores.reverse().forEach(restore => restore()); descriptors.reverse().forEach(restore => restore());
    for (const { object, name, old } of descriptorChecks) assert.deepEqual(Object.getOwnPropertyDescriptor(object, name), old, "EXACT_GLOBAL_DESCRIPTOR_RESTORED_" + name);
    modules.clear(); overrides.clear(); report.cleanup = { descriptorsRestored: true, loaderClosed: true };
    console.log("CONTROLLER_RESULT " + JSON.stringify(report));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

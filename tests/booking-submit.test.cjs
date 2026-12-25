// Offline integration tests for the actual booking handler and REST wrapper.
// All network calls are intercepted; no real configuration is loaded.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const { NextRequest } = require("next/server");

const root = path.resolve(__dirname, "..");
const fixture = {
  clinicId: "demo", serviceId: "undersokelse", date: "2027-02-01",
  time: "10:00", name: "Test Customer", phone: "00000000",
  email: "customer@example.invalid",
};

async function run({ configured = true, store = "success", email = "success", input = fixture } = {}) {
  const calls = [];
  const env = {
    ...(configured ? { NEXT_PUBLIC_SUPABASE_URL: "https://database.example.invalid",
      SUPABASE_SERVICE_ROLE_KEY: "test-only" } : {}),
    ...(email !== "missing" ? { RESEND_API_KEY: "test-only" } : {}),
    LEAD_NOTIFY_EMAIL: "clinic@example.invalid",
    NEXT_PUBLIC_BASE_URL: "https://app.example.invalid",
    BOOKING_SECRET: "test-only",
    INNGEST_EVENT_KEY: "test-only",
  };
  let persisted = null;
  const fetchMock = async (url, options = {}) => {
    const address = new URL(url);
    const data = options.body ? JSON.parse(options.body) : null;
    if (address.hostname === "database.example.invalid") {
      if (options.method !== "POST") return Response.json([]);
      calls.push("save");
      if (store === "error") return new Response("unavailable", { status: 503 });
      if (store === "network") throw new Error("offline");
      if (store === "unconfirmed") return Response.json([]);
      persisted = data;
      return Response.json([data], { status: 201 });
    }
    assert.ok(persisted, "No notification may occur before the booking is saved");
    if (address.hostname === "inn.gs") {
      calls.push("event");
      assert.equal(data.data.bookingId, persisted.id);
      return Response.json({ ok: true });
    }
    if (address.hostname === "api.resend.com") {
      const clinic = data.to[0] === env.LEAD_NOTIFY_EMAIL;
      calls.push(clinic ? "clinic" : "receipt");
      if (clinic && email === "clinic-error" || !clinic && email === "receipt-error") {
        return new Response("unavailable", { status: 503 });
      }
      assert.deepEqual(data.to, [clinic ? env.LEAD_NOTIFY_EMAIL : fixture.email]);
      return Response.json({ id: "fake-message-id" });
    }
    throw new Error("Unexpected URL in offline test: " + url);
  };
  const cache = new Map();
  const context = vm.createContext({
    fetch: fetchMock, process: { env }, Buffer, console: { log() {}, warn() {}, error() {} },
  });
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} };
    cache.set(file, mod);
    const source = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const fn = vm.runInContext("(function(require,module,exports){" + source + "\n})", context);
    fn((specifier) => {
      if (specifier.startsWith("@/")) return load(path.join(root, specifier.slice(2) + ".ts"));
      if (specifier.startsWith(".")) return load(path.resolve(path.dirname(file), specifier + ".ts"));
      return require(specifier);
    }, mod, mod.exports);
    return mod.exports;
  }
  const { POST } = load(path.join(root, "app/api/booking/route.ts"));
  const response = await POST(new NextRequest("https://app.example.invalid/api/booking", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  }));
  return { status: response.status, body: await response.json(), calls, persisted };
}

test("missing database configuration cannot register or notify", async () => {
  const r = await run({ configured: false });
  assert.equal(r.status, 503);
  assert.equal(r.body.ok, false);
  assert.deepEqual(r.calls, []);
});
for (const store of ["error", "network", "unconfirmed"]) {
  test("unsuccessful storage (" + store + ") cannot register or notify", async () => {
    const r = await run({ store });
    assert.equal(r.status, 503);
    assert.equal(r.body.ok, false);
    assert.deepEqual(r.calls, ["save"]);
  });
}
test("successful insertion creates a pending request, not a confirmed appointment", async () => {
  const r = await run();
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.status, "pending");
  assert.equal(r.body.booking.id, r.persisted.id);
  assert.equal(r.persisted.status, "pending");
  assert.equal(r.body.clinicNotified, true);
  assert.equal(r.body.receiptSent, true);
  assert.match(r.body.message, /ikke bekreftet/);
  assert.deepEqual(r.calls, ["save", "event", "clinic", "receipt"]);
});
for (const email of ["missing", "clinic-error", "receipt-error"]) {
  test("saved request accurately reports notification failure (" + email + ")", async () => {
    const r = await run({ email });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, "pending");
    assert.equal(r.body.ok, true);
    assert.equal(r.body.booking.id, r.persisted.id);
    assert.equal(r.body.clinicNotified, email === "receipt-error");
    assert.equal(r.body.receiptSent, false);
    assert.match(r.body.message, /ikke/);
    assert.equal(r.calls.includes("receipt"), email === "receipt-error");
  });
}
test("invalid input does not save or notify", async () => {
  const r = await run({ input: { ...fixture, serviceId: "invalid" } });
  assert.equal(r.status, 400);
  assert.deepEqual(r.calls, []);
});

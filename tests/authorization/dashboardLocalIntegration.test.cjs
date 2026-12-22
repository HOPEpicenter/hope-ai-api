const assert = require("node:assert/strict");
const { AsyncLocalStorage } = require("node:async_hooks");
const { spawn } = require("node:child_process");
const { createHash, randomBytes } = require("node:crypto");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
require("ts-node").register({ compilerOptions: { lib: ["es2022", "dom"] } });
const ts = require("typescript");
const { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } = require("jose");

const dashboard = process.argv[2];
if (!dashboard || !path.isAbsolute(dashboard)) throw new Error("Provide the absolute dashboard worktree path");

function extractMethods(file, names, dependencies) {
  const parsed = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true);
  const found = new Map();
  function visit(node) {
    if (ts.isMethodDeclaration(node) && names.includes(node.name.getText(parsed))) {
      const name = node.name.getText(parsed);
      found.set(name, node.getText(parsed).replace(new RegExp(`^async ${name}`), `async function ${name}`));
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  assert.equal(found.size, names.length);
  const output = ts.transpileModule([...found.values()].join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText;
  return new Function(...Object.keys(dependencies), `${output}\nreturn {${names.join(",")}};`)(...Object.values(dependencies));
}

function extractFunctions(file, names, dependencies) {
  const parsed = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true);
  const found = parsed.statements.filter(node =>
    ts.isFunctionDeclaration(node) && node.name && names.includes(node.name.text));
  assert.equal(found.length, names.length);
  const output = ts.transpileModule(found.map(node => node.getText(parsed).replace(/^export\s+/, "")).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText;
  return new Function(...Object.keys(dependencies), `${output}\nreturn {${names.join(",")}};`)(...Object.values(dependencies));
}

async function availablePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function main() {
  const { encode, getToken } = await import(pathToFileURL(path.join(dashboard, "node_modules", "next-auth", "jwt.js")).href);
  const azuritePort = await availablePort();
  const location = mkdtempSync(path.join(os.tmpdir(), "hope-auth-integration-"));
  const azurite = spawn(process.execPath, [
    require.resolve("azurite/dist/src/table/main.js"), "--silent", "--disableTelemetry", "--tableHost", "127.0.0.1",
    "--tablePort", String(azuritePort), "--location", location
  ], { stdio: "ignore" });
  let server;
  const originalEnvironment = { ...process.env };
  const originalFetch = globalThis.fetch;
  const tenant = "11111111-1111-4111-8111-111111111111";
  const client = "22222222-2222-4222-8222-222222222222";
  const apiId = "33333333-3333-4333-8333-333333333333";
  const audience = `api://${apiId}`;
  const issuer = `https://login.microsoftonline.com/${tenant}/v2.0`;
  const apiKey = randomBytes(32).toString("hex");
  const adminKey = randomBytes(32).toString("hex");
  const aesKey = randomBytes(32);
  const authSecret = randomBytes(32).toString("base64");
  const endpoint = `http://127.0.0.1:${azuritePort}/devstoreaccount1`;
  const emulatorKey = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";
  const storage = `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${emulatorKey};TableEndpoint=${endpoint};`;
  const identities = [
    { staffId: "pastor", role: "Pastor", oid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    { staffId: "leader", role: "Ministry Leader", oid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
    { staffId: "staff", role: "Staff", oid: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }
  ];
  try {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "integration-key";
    const signingKey = createLocalJWKSet({ keys: [jwk] });
    Object.assign(process.env, {
      NODE_ENV: "test", HOPE_API_KEY: apiKey, HOPE_ADMIN_API_KEY: adminKey,
      HOPE_ADMIN_STAFF_IDS: "pastor", AUTH_ADMIN_OBJECT_IDS: identities[0].oid,
      AUTH_SECRET: authSecret, AUTH_MICROSOFT_ENTRA_ID_ID: client,
      AUTH_MICROSOFT_ENTRA_ID_ISSUER: issuer, HOPE_API_APPLICATION_ID: apiId,
      FEATURE_HOPE_DASHBOARD_TRUSTED_AUTH: "true",
      FEATURE_HOPE_DASHBOARD_TOKEN_CUSTODY: "true",
      FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION: "true",
      FEATURE_ENTRA_ADMIN_AUTHORIZATION: "true",
      HOPE_ENTRA_TENANT_ID: tenant, HOPE_ENTRA_API_AUDIENCE: audience,
      HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS: client, HOPE_ENTRA_REQUIRED_SCOPES: "staff.access",
      HOPE_ENTRA_REQUIRED_ROLES: "", HOPE_TABLE_AUTH_MODE: "connection-string",
      CI: "false", HOPE_FORCE_AZURITE: "0", STORAGE_CONNECTION_STRING: storage, AzureWebJobsStorage: storage,
      HOPE_LOCAL_CUSTODY_TABLE_ENDPOINT: endpoint, HOPE_LOCAL_CUSTODY_TENANT_ID: tenant,
      HOPE_LOCAL_CUSTODY_CLIENT_ID: client, HOPE_LOCAL_CUSTODY_API_AUDIENCE: audience,
      HOPE_LOCAL_CUSTODY_ISSUER: issuer, HOPE_LOCAL_CUSTODY_PUBLIC_JWKS: JSON.stringify({ keys: [jwk] }),
      HOPE_LOCAL_CUSTODY_KEY_VERSION: "v1", HOPE_LOCAL_CUSTODY_KEY_BASE64: aesKey.toString("base64")
    });
    const { localCustodyTable } = require("../../src/config/dashboardTokenCustodyLocal");
    const staffTable = localCustodyTable(endpoint, "StaffEvents");
    const custodyTable = localCustodyTable(endpoint, "DashboardTokenCustodyLocal");
    for (let attempt = 0; ; attempt++) {
      try { await staffTable.createTable(); break; }
      catch (error) {
        if (attempt === 100 || azurite.exitCode !== null) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    for (const [index, identity] of identities.entries()) {
      await staffTable.createEntity({
        partitionKey: identity.staffId, rowKey: "event-1", eventId: `event-${index}`,
        staffId: identity.staffId, type: "staff.created", occurredAt: new Date().toISOString(),
        actorId: "fixture", dataJson: JSON.stringify({
          displayName: `Synthetic ${identity.role}`, roleLabel: identity.role, status: "active",
          entraTenantId: tenant, entraObjectId: identity.oid, email: `${identity.staffId}@example.invalid`
        })
      });
    }
    const directory = require("../../src/services/staff/readCanonicalStaffDirectory");
    const { StaffEventsRepository } = require("../../src/repositories/staffEventsRepository");
    const originalDirectoryRead = directory.readCanonicalStaffDirectory;
    const originalIdentityRead = directory.readCanonicalStaffIdentity;
    directory.readCanonicalStaffDirectory = () => originalDirectoryRead(new StaffEventsRepository(staffTable));
    directory.readCanonicalStaffIdentity = id => originalIdentityRead(id, new StaffEventsRepository(staffTable));
    const areas = require("../../src/services/ministryAreas/ministryAreaCommands");
    areas.readMinistryAreas = async () => [];
    const verifier = require("../../src/services/authorization/verifyEntraStaffAccessToken");
    const originalVerify = verifier.verifyEntraStaffAccessToken;
    verifier.verifyEntraStaffAccessToken = (token, config, key) => originalVerify(token, config, key ?? signingKey);
    const routes = {
      "/api/dashboard-token-custody": require("../../src/functions/postDashboardTokenCustody").postDashboardTokenCustody,
      "/api/dashboard-token-custody/resolve": require("../../src/functions/postDashboardTokenCustodyResolve").postDashboardTokenCustodyResolve,
      "/api/dashboard-token-custody/revoke": require("../../src/functions/postDashboardTokenCustodyRevoke").postDashboardTokenCustodyRevoke,
      "/api/staff-identities": require("../../src/functions/getStaffIdentities").getStaffIdentities
    };
    const selfBinding = require("../../src/functions/getStaffIdentityByEntraBinding").getStaffIdentityByEntraBinding;
    const requests = [];
    server = http.createServer(async (req, res) => {
      try {
        let body = "";
        for await (const chunk of req) body += chunk;
        const match = req.url.match(/^\/api\/staff-identities\/entra\/([^/]+)\/([^/]+)$/);
        const handler = match ? selfBinding : routes[req.url];
        if (!handler) { res.writeHead(404).end(); return; }
        requests.push({ path: req.url, authorization: req.headers.authorization });
        const log = Object.assign(() => {}, { error() {}, warn() {}, info() {} });
        const context = { log };
        await handler(context, {
          method: req.method, headers: req.headers, body: body ? JSON.parse(body) : undefined,
          params: match ? { entraTenantId: match[1], entraObjectId: match[2] } : {}
        });
        res.writeHead(context.res.status, { "content-type": "application/json" });
        res.end(JSON.stringify(context.res.body));
      } catch {
        res.writeHead(500).end();
      }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    process.env.HOPE_API_BASE_URL = `http://127.0.0.1:${server.address().port}/api`;
    globalThis.fetch = (input, init) => {
      const url = new URL(String(input));
      if (url.hostname !== "127.0.0.1" || url.port !== String(server.address().port)) throw new Error("External network forbidden");
      return originalFetch(input, init);
    };

    const custody = require(path.join(dashboard, "src/lib/auth/hopeApiTokenCustody.ts"));
    const activation = require(path.join(dashboard, "src/lib/auth/hopeApiStaffActivation.ts"));
    const { resolveStaffSignInAccess } = require(path.join(dashboard, "src/lib/auth/resolveStaffSignInAccess.ts"));
    const configuration = activation.readHopeApiStaffActivationConfiguration({
      featureFlag: "true", dashboardClientId: client, apiApplicationId: apiId
    });
    const authHelpers = extractFunctions(path.join(dashboard, "src", "auth.ts"),
      ["normalizeIdentifier", "getExpectedTenantId", "getAllowedObjectIds", "getAdminObjectIds",
        "hasExpectedTenant", "isFallbackApprovedIdentity", "resolveStaffAccess",
        "isAuthorizedSession", "isDashboardAdministratorSession"], {
        resolveStaffSignInAccess, hopeApiStaffActivation: configuration,
        readHopeApiStaffActivationCandidate: activation.readHopeApiStaffActivationCandidate
      });
    const authCallbacks = extractMethods(path.join(dashboard, "src/auth.ts"), ["signIn", "jwt", "session", "signOut"], {
      MICROSOFT_ENTRA_PROVIDER_ID: "microsoft-entra-id", trustedAuthEnabled: true,
      localCustodyBaseUrl: custody.localCustodyBaseUrl, hopeApiStaffActivation: configuration,
      resolveStaffAccess: authHelpers.resolveStaffAccess,
      isFallbackApprovedIdentity: authHelpers.isFallbackApprovedIdentity,
      normalizeIdentifier: authHelpers.normalizeIdentifier, hasExpectedTenant: authHelpers.hasExpectedTenant,
      readHopeApiStaffActivationCandidate: activation.readHopeApiStaffActivationCandidate,
      createDashboardCustodySession: custody.createDashboardCustodySession,
      revokeDashboardCustodySession: custody.revokeDashboardCustodySession
    });
    const context = new AsyncLocalStorage();
    const { getBackendAuthorization } = extractFunctions(path.join(dashboard, "src/lib/auth/backendAccessToken.ts"),
      ["getBackendAuthorization"], {
        headers: async () => new Headers({ cookie: context.getStore().cookie }), getToken,
        dashboardTrustedAuthEnabled: custody.dashboardTrustedAuthEnabled,
        resolveDashboardCustodySession: custody.resolveDashboardCustodySession
      });
    class DashboardAccessError extends Error {}
    const { getBackendJson, getBackendAdminJson } = extractFunctions(path.join(dashboard, "src/lib/api/server.ts"),
      ["requireAuthorizedDashboardSession", "getCanonicalStaffActor", "requireDashboardAdministrator", "getBackendJson", "getBackendAdminJson"], {
        auth: async () => context.getStore().session, isAuthorizedSession: authHelpers.isAuthorizedSession,
        isDashboardAdministratorSession: authHelpers.isDashboardAdministratorSession,
        normalizeIdentifier: authHelpers.normalizeIdentifier, getServerApiBaseUrl: () => process.env.HOPE_API_BASE_URL,
        getServerApiKey: () => apiKey, getServerAdminApiKey: () => adminKey,
        DashboardAccessError, getBackendAuthorization, fetch: globalThis.fetch
      });
    const sessions = [];
    for (const identity of identities) {
      const accessToken = await new SignJWT({
        ver: "2.0", tid: tenant, oid: identity.oid, azp: client, scp: "staff.access"
      }).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).setIssuer(issuer).setAudience(audience)
        .setIssuedAt().setExpirationTime("5m").sign(privateKey);
      const account = { provider: "microsoft-entra-id", access_token: accessToken, token_type: "Bearer", id_token: "different.id.token" };
      const profile = { oid: identity.oid, tid: tenant };
      assert.equal(await authCallbacks.signIn({ account, profile }), true, `${identity.role} self-binding`);
      const jwt = await authCallbacks.jwt({ token: {}, account, profile });
      assert.match(jwt.dashboardCustodyReference, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(JSON.stringify(jwt).includes(accessToken), false);
      const rowKey = createHash("sha256").update(jwt.dashboardCustodyReference).digest("hex");
      const row = await custodyTable.getEntity("dashboard-local-v1", rowKey);
      assert.equal(JSON.stringify(row).includes(accessToken), false);
      assert.equal(JSON.stringify(row).includes(jwt.dashboardCustodyReference), false);
      assert.equal(typeof row.ciphertext, "string");
      assert.ok(row.ciphertext.length > 0);
      const session = await authCallbacks.session({ session: { user: {} }, token: jwt });
      assert.equal(JSON.stringify(session).includes(accessToken), false);
      assert.equal(JSON.stringify(session).includes(jwt.dashboardCustodyReference), false);
      assert.equal(JSON.stringify(session).includes(apiKey), false);
      assert.equal(JSON.stringify(session).includes(adminKey), false);
      assert.equal(JSON.stringify(session).includes(aesKey.toString("base64")), false);
      assert.equal(JSON.stringify(session).includes(authSecret), false);
      const encoded = await encode({ secret: authSecret, salt: "authjs.session-token", token: jwt });
      const state = { session, cookie: `authjs.session-token=${encoded}` };
      const result = await context.run(state, () => getBackendJson("/staff-identities"));
      assert.equal(result.items.length, 3);
      assert.equal(result.items.some(item => item.email), false);
      assert.ok(requests.some(req => req.path === "/api/staff-identities" && req.authorization === `Bearer ${accessToken}`));
      sessions.push({ identity, accessToken, jwt, state });
      console.log(`PASS ${identity.role}: signed self-binding, encrypted custody, protected request, minimal directory`);
    }
    assert.equal(await authCallbacks.signIn({
      account: { provider: "microsoft-entra-id", access_token: sessions[2].accessToken,
        id_token: "different.id.token", token_type: "Bearer" },
      profile: { oid: identities[0].oid, tid: tenant }
    }), false);
    assert.equal(await authCallbacks.signIn({
      account: { provider: "microsoft-entra-id", access_token: sessions[2].accessToken,
        id_token: sessions[2].accessToken, token_type: "Bearer" },
      profile: { oid: identities[2].oid, tid: tenant }
    }), false);
    console.log("PASS cross-binding and ID-token substitution denied");
    const admin = await context.run(sessions[0].state, () => getBackendAdminJson("/staff-identities"));
    assert.ok(admin.items.some(item => item.email));
    await assert.rejects(() => context.run(sessions[2].state, () => getBackendAdminJson("/staff-identities")));
    const unauthorizedAdmin = await fetch(`${process.env.HOPE_API_BASE_URL}/staff-identities`, {
      headers: { "x-api-key": apiKey, "x-admin-api-key": adminKey, authorization: `Bearer ${sessions[2].accessToken}` }
    });
    assert.equal(unauthorizedAdmin.status, 403);
    const missingAdminKey = await fetch(`${process.env.HOPE_API_BASE_URL}/staff-identities`, {
      headers: { "x-api-key": apiKey, "x-hope-admin-actor-id": "pastor", authorization: `Bearer ${sessions[0].accessToken}` }
    });
    assert.equal(missingAdminKey.status, 200);
    assert.equal((await missingAdminKey.json()).items.some(item => item.email), false);
    const wrongAdminKey = await fetch(`${process.env.HOPE_API_BASE_URL}/staff-identities`, {
      headers: { "x-api-key": apiKey, "x-admin-api-key": "wrong", authorization: `Bearer ${sessions[0].accessToken}` }
    });
    assert.equal(wrongAdminKey.status, 401);
    const mismatch = await fetch(`${process.env.HOPE_API_BASE_URL}/staff-identities`, {
      headers: { "x-api-key": apiKey, authorization: `Bearer ${sessions[2].accessToken}`, "x-hope-staff-actor-id": "pastor" }
    });
    assert.equal(mismatch.status, 403);
    console.log("PASS administrator key, configured actor, bearer and conflicting-actor enforcement");
    for (const [index, saved] of sessions.entries()) {
      async function changeRole(roleLabel, offset) {
        await staffTable.createEntity({
          partitionKey: saved.identity.staffId, rowKey: `role-${offset}`, eventId: `role-${index}-${offset}`,
          staffId: saved.identity.staffId, type: "staff.updated",
          occurredAt: new Date(Date.now() + offset * 1000).toISOString(),
          actorId: "fixture", dataJson: JSON.stringify({ roleLabel })
        });
      }
      await changeRole("Unknown", 1);
      await assert.rejects(() => context.run(saved.state, () => getBackendJson("/staff-identities")));
      await changeRole(saved.identity.role, 2);
      await context.run(saved.state, () => getBackendJson("/staff-identities"));
    }
    console.log("PASS current backend canonical role controls all three sessions");
    const browserRequest = await fetch(`${process.env.HOPE_API_BASE_URL}/dashboard-token-custody/resolve`, {
      method: "POST", headers: { "x-api-key": apiKey, origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ sessionReference: sessions[0].jwt.dashboardCustodyReference })
    });
    assert.equal(browserRequest.status, 403);
    const simultaneous = await context.run(sessions[2].state, () => Promise.all([
      getBackendJson("/staff-identities"), getBackendJson("/staff-identities")
    ]));
    assert.equal(simultaneous.length, 2);
    console.log("PASS concurrent dashboard protected requests");
    const signOutRace = await Promise.allSettled([
      context.run(sessions[2].state, () => getBackendJson("/staff-identities")),
      authCallbacks.signOut({ token: sessions[2].jwt })
    ]);
    assert.equal(signOutRace[1].status, "fulfilled");
    const revokedKey = createHash("sha256").update(sessions[2].jwt.dashboardCustodyReference).digest("hex");
    const signedOutRow = await custodyTable.getEntity("dashboard-local-v1", revokedKey);
    assert.equal(signedOutRow.state, "revoked");
    assert.equal(signedOutRow.ciphertext, "");
    await assert.rejects(() => context.run(sessions[2].state, () => getBackendJson("/staff-identities")));
    console.log("PASS sign-out revokes session and subsequent protected request is denied");
    const expiredJwt = await encode({
      secret: authSecret, salt: "authjs.session-token", maxAge: -60, token: sessions[1].jwt
    });
    await assert.rejects(() => context.run({ ...sessions[1].state, cookie: `authjs.session-token=${expiredJwt}` },
      () => getBackendJson("/staff-identities")));
    console.log("PASS expired dashboard session denies protected request");
    const expiringToken = await new SignJWT({
      ver: "2.0", tid: tenant, oid: identities[1].oid, azp: client, scp: "staff.access"
    }).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).setIssuer(issuer).setAudience(audience)
      .setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + 4).sign(privateKey);
    const expiringReference = await custody.createDashboardCustodySession(expiringToken);
    const expiringJwt = { ...sessions[1].jwt, dashboardCustodyReference: expiringReference };
    const expiringCookie = await encode({ secret: authSecret, salt: "authjs.session-token", token: expiringJwt });
    await new Promise(resolve => setTimeout(resolve, 4500));
    await assert.rejects(() => context.run({ ...sessions[1].state, cookie: `authjs.session-token=${expiringCookie}` },
      () => getBackendJson("/staff-identities")));
    console.log("PASS expired delegated token denies protected request");

    Object.assign(process.env, {
      FEATURE_PERMANENT_PUBLIC_VISIT_BRIDGE: "true",
      HOPE_PERMANENT_VISIT_PUBLIC_ORIGIN: "https://public.example.invalid",
      HOPE_PERMANENT_VISIT_API_BASE_URL: "https://backend.example.invalid/api",
      HOPE_PERMANENT_VISIT_BRIDGE_KEY: randomBytes(32).toString("hex")
    });
    const { forwardPermanentPublicVisit } = require(path.join(dashboard, "src/server/permanentPublicVisitBridge.ts"));
    let publicCalls = 0;
    const publicResponse = await forwardPermanentPublicVisit("registration", new Request(
      "https://public.example.invalid/api/public-visit/registration", {
        method: "POST", headers: { origin: "https://public.example.invalid", "content-type": "application/json" },
        body: JSON.stringify({
          token: "p1.synthetic.signature", submissionId: "44444444-4444-4444-8444-444444444444",
          body: { name: "Synthetic Visitor", contactConsent: true }
        })
      }
    ), async (_url, init) => {
      publicCalls++;
      assert.equal(new Headers(init.headers).has("authorization"), false);
      return Response.json({ status: "recorded", accepted: true });
    });
    assert.equal(publicResponse.status, 200);
    assert.equal(publicCalls, 1);
    console.log("PASS public registration bridge works without Staff session or bearer (synthetic upstream)");
  } finally {
    globalThis.fetch = originalFetch;
    if (server) await new Promise(resolve => server.close(resolve));
    if (azurite.exitCode === null) {
      const exited = new Promise(resolve => azurite.once("exit", resolve));
      azurite.kill();
      await exited;
    }
    rmSync(location, { recursive: true, force: true });
    for (const name of Object.keys(process.env)) if (!(name in originalEnvironment)) delete process.env[name];
    Object.assign(process.env, originalEnvironment);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });

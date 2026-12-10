/**
 * Protocol conformance: what the server does with protocol methods. No tool is called.
 *
 * The one exception is a tools/call for a tool name that cannot exist, to see how an unknown tool
 * is answered; it is skipped when calls.mode is none. Each check records an observation and, where
 * the MCP specification states a requirement, a finding.
 */
import * as auth from "./auth.ts";
import { PROTOCOL_VERSION, PolicyDenied, Session, UNKNOWN_METHOD, UNKNOWN_TOOL, describe, errorOf, resultOf } from "./client.ts";
import { finding, isObject } from "./records.ts";
import type { Finding, Severity } from "./records.ts";
import type { Json, Target } from "./target.ts";

const METHOD_NOT_FOUND = -32601;
const LIST_METHODS: [string, string][] = [["tools", "tools/list"], ["prompts", "prompts/list"], ["resources", "resources/list"]];

export async function run(target: Target, endpoint = "main"): Promise<{ observations: Json; findings: Finding[] }> {
  const obs: Json = {};
  const out: Finding[] = [];
  const ep = target.policy.endpoint(endpoint);
  const note = (rule: string, severity: Severity, message: string, evidence?: Json) => out.push(finding(rule, severity, "conformance", message, null, evidence));

  if (ep.transport === "streamable-http" && target.policy.authMethod === "oauth") {
    try {
      const d = await auth.discover(ep.url!);
      obs.authorization = Object.fromEntries(["unauthenticated_status", "protected_resource_metadata", "challenge_names_metadata", "authorization_server_metadata", "issuer", "resource", "scopes", "pkce_methods", "grant_types", "client_id_metadata_documents"].map((k) => [k, d[k] ?? null]));
      obs.authorization.dynamic_client_registration = Boolean(d.registration_endpoint);
      obs.authorization.device_authorization_grant = Boolean(d.device_authorization_endpoint);
      if (d.unauthenticated_status !== 401) note("auth-unauthenticated-not-401", "warning", `A request without a token was answered with HTTP ${d.unauthenticated_status}, not 401.`);
      if (!d.protected_resource_metadata) note("auth-no-protected-resource-metadata", "warning", "The server publishes no OAuth protected resource metadata (RFC 9728), required since the 2025-06-18 revision. The authorization server was found at the server's own origin, the 2025-03-26 fallback; a client that follows only the current specification cannot log in.");
      else if (!d.challenge_names_metadata) note("auth-challenge-without-metadata", "note", "The 401 carries no resource_metadata in WWW-Authenticate; the protected resource metadata was found at the well-known path instead.");
      if (d.resource && String(d.resource).replace(/\/+$/, "") !== ep.url!.replace(/\/+$/, "")) note("auth-resource-mismatch", "note", "The protected resource metadata names a resource other than the endpoint URL.", d.resource);
    } catch (e) {
      if (!(e instanceof auth.AuthError)) throw e;
      obs.authorization = { error: e.message };
      note("auth-discovery-failed", "error", "Authorization server discovery failed, so a client cannot log in by the MCP authorization flow.", e.message);
    }
  }

  await Session.use(target, endpoint, async (s) => {
    const init = s.init;
    const caps: Json = isObject(init.capabilities) ? init.capabilities : {};
    obs.initialize = {
      requested_version: target.policy.protocolVersion ?? PROTOCOL_VERSION, negotiated_version: init.protocolVersion ?? null,
      server_info: init.serverInfo ?? null, capabilities: Object.keys(caps).sort(),
      has_instructions: Boolean(init.instructions), instructions_characters: String(init.instructions ?? "").length,
    };
    if (!init.protocolVersion) note("initialize-no-version", "error", "The initialize result has no protocolVersion.");
    if (!init.serverInfo?.name) note("initialize-no-server-info", "warning", "The initialize result has no serverInfo.name.");
    if (ep.transport === "streamable-http") obs.session = { issues_session_id: Boolean(s.sessionId) };

    const ping = await s.request("ping");
    obs.ping = { ok: resultOf(ping) !== null, seconds: ping.seconds };
    if (!resultOf(ping)) note("ping-unanswered", "warning", "ping was not answered with a result.", describe(ping));

    const unknown = await s.request(UNKNOWN_METHOD);
    const code = errorOf(unknown)?.code ?? null;
    obs.unknown_method = { error_code: code, http_status: unknown.httpStatus };
    if (code !== METHOD_NOT_FOUND) note("unknown-method-not-32601", "warning", `An unknown method was answered with ${describe(unknown)}, not JSON-RPC error -32601 (Method not found).`);

    obs.lists = {};
    for (const [cap, method] of LIST_METHODS) {
      const { items, pages, failed } = await s.listAll(method, cap);
      const declared = cap in caps;
      obs.lists[cap] = { declared, answered: !failed, items: items.length, pages, error_code: failed ? (errorOf(failed)?.code ?? null) : null };
      if (declared && failed) note("capability-declared-not-served", "error", `The server declares the ${cap} capability and ${method} fails.`, describe(failed));
      // With items it hides something from a client that goes by capabilities; an empty list hides nothing.
      if (!declared && !failed) note("capability-served-not-declared", items.length ? "warning" : "note", `${method} answers ${items.length ? `with ${items.length} item(s)` : "with an empty list"} though the ${cap} capability is not declared.`);
      if (cap === "tools" && !failed) {
        const names = items.map((t) => String(t.name)).sort();
        if (new Set(names).size !== names.length) note("tools-list-duplicates", "error", "tools/list returns the same name more than once; with pagination this means the cursor repeats items.");
        const again = await s.listAll(method, cap);
        if (!again.failed && again.items.map((t) => String(t.name)).sort().join("\n") !== names.join("\n")) {
          note("tools-list-unstable", "warning", "Two tools/list calls seconds apart returned different tool sets.", { first: names.length, second: again.items.length });
        }
      }
    }
    obs.list_changed = Object.fromEntries(Object.entries(caps).filter(([, v]) => isObject(v)).map(([k, v]) => [k, Boolean((v as Json).listChanged)]));

    try {
      const reply = await s.request("tools/call", { name: UNKNOWN_TOOL, arguments: {} });
      const isError = Boolean(resultOf(reply)?.isError);
      obs.unknown_tool = { error_code: errorOf(reply)?.code ?? null, is_error_result: isError, http_status: reply.httpStatus };
      if (!errorOf(reply) && !isError && !reply.error) note("unknown-tool-accepted", "error", "A call to a tool that does not exist was answered with a result that is not an error.");
    } catch (e) {
      if (!(e instanceof PolicyDenied)) throw e;
      obs.unknown_tool = { skipped: e.message };
    }
  });
  return { observations: obs, findings: out };
}

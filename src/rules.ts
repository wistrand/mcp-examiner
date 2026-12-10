/**
 * What each rule id means to a reader: the text a report prints above the findings of a rule.
 *
 * A finding's own `message` says what was seen on one tool. The entry here says, once per rule,
 * why that matters to someone who connects an agent to the server, and what to do about it:
 *
 *     title   the rule in plain words, as a heading
 *     why     what goes wrong for an agent, or what the reader is being told
 *     fix     what the server's owner can change
 *     use     what someone who only uses the server can do meanwhile
 *
 * A rule without an entry still shows in a report, with its id as the heading. report.build lists
 * such rules so that a new rule does not stay unexplained.
 */
export interface Explanation {
  title: string;
  why: string;
  fix?: string;
  use?: string;
}

export const EXPLAIN: Record<string, Explanation> = {
  // ---- static: the listing
  "tool-description-missing": {
    title: "Tool without a description",
    why: "A model chooses a tool by its description. Without one it has only the name and the schema, and picks the tool wrongly or never.",
    fix: "Write what the tool does, when to use it and what comes back.",
    use: "Describe the tool in the target's skill, or keep it away from agents.",
  },
  "tool-description-short": {
    title: "Description too short to choose by",
    why: "A few words seldom say when to use the tool or what it returns.",
    fix: "Say what it does, what it needs and what it returns.",
    use: "Add the missing facts to the target's skill.",
  },
  "tool-description-long": {
    title: "Very long description",
    why: "Some clients cut descriptions at a length of their own, so guidance near the end may never reach the model. Long text also costs tokens in every request.",
    fix: "Put the purpose and the rules for use first. Move reference detail to parameter descriptions or to documentation.",
    use: "Check what your client does with long descriptions.",
  },
  "tool-name-invalid": {
    title: "Name outside the recommended form",
    why: "Clients and model APIs restrict tool names. A name outside the specification's form may be refused or rewritten.",
    fix: "Use letters, digits, underscore, hyphen and dot, at most 128 characters.",
  },
  "tool-name-not-portable": {
    title: "Name that some model APIs will not take",
    why: "Several model APIs allow 64 characters from letters, digits, underscore and hyphen. A client has to rename the tool to use it there, and the new name no longer matches the documentation.",
    fix: "Shorten the name and drop dots.",
    use: "Expect your client to show another name for this tool.",
  },
  "tool-name-duplicate": {
    title: "Two tools with the same name",
    why: "A call by that name can reach either tool. Clients usually keep one and drop the other without saying so.",
    fix: "Give every tool its own name.",
  },
  "tool-name-ambiguous": {
    title: "Tool names made of the same words",
    why: "Names that differ only in word order or casing look alike to a model, which then has to tell the tools apart by description alone.",
    fix: "Rename one, or say in each description when to use which.",
    use: "Write the difference into the target's skill.",
  },
  "param-description-missing": {
    title: "Required parameter without a description",
    why: "The model must fill this parameter in and has only its name and type to go on, so it guesses the form of the value.",
    fix: "Describe each required parameter: what it is, its form, and where the value comes from.",
    use: "Record a working call as a fixture and the form of the value in the skill.",
  },
  "param-description-missing-optional": {
    title: "Optional parameter without a description",
    why: "An option nobody describes is either never used or used wrongly.",
    fix: "Describe it, or remove it.",
  },
  "schema-missing": {
    title: "Tool without an input schema",
    why: "The specification requires inputSchema. Without it a client can neither build a call nor check one.",
    fix: "Declare an object schema, with empty properties when the tool takes none.",
  },
  "schema-required-undeclared": {
    title: "`required` names a parameter that is not declared",
    why: "A caller cannot satisfy a requirement for a parameter the schema does not describe, and strict clients refuse the schema.",
    fix: "Declare the property, or take it out of `required`.",
  },
  "schema-required-absent": {
    title: "Schema with no `required` key",
    why: "With properties and no `required` list, a caller cannot tell \"everything is optional\" from \"the author forgot\".",
    fix: "State `required`, as an empty list when nothing is.",
  },
  "schema-param-untyped": {
    title: "Parameter without a type",
    why: "The model does not know whether to send text, a number or a list.",
    fix: "Give every parameter a type.",
  },
  "schema-param-free-form": {
    title: "Object parameter with no declared properties",
    why: "The model has to invent the keys, and calls fail until it finds them by trial.",
    fix: "Declare the object's properties, or describe them with an example.",
    use: "Put a working example in the target's fixtures.",
  },
  "param-naming-mixed": {
    title: "snake_case and camelCase in one tool",
    why: "A model that has written one parameter in one style writes the next in the same style, and the server then refuses or ignores it.",
    fix: "Use one style in a tool, and better in the whole server.",
  },
  "schema-default-wrong-type": {
    title: "Default of another type than declared",
    why: "A client that fills in defaults sends a value that the server's own schema does not allow.",
    fix: "Make the default match the declared type.",
  },
  "schema-default-is-prose": {
    title: "Default that reads as a sentence",
    why: "A default is a value, sent when the parameter is left out. A sentence in that place is sent to the server as data.",
    fix: "Move the text to the description. Make the default a real value or remove it.",
  },
  "enum-in-prose": {
    title: "Allowed values listed in prose only",
    why: "Without an enum the schema cannot refuse a wrong value, and the model has to pick the list out of a sentence.",
    fix: "Declare the values as an enum.",
  },
  "annotations-missing": {
    title: "Tool without annotations",
    why: "By the specification's defaults a tool without annotations counts as writing, destructive and open-world. Clients ask for confirmation more often, and this examiner's read-only mode does not call it.",
    fix: "Set readOnlyHint, destructiveHint, idempotentHint and openWorldHint truthfully.",
    use: "Read the description. If the tool only reads, add its name to `calls.allow` in the policy.",
  },
  "annotation-readonly-contradicts-name": {
    title: "Marked read-only, named like a write",
    why: "Clients skip confirmation for a tool marked readOnlyHint, and this examiner's read-only mode calls it. If the tool does change something, both are wrong. The check reads only the name. It is an error when the name leads with a verb that changes data, or with no verb (delete_note, note_delete). It is a warning when the name leads with a verb that reads or only starts something (get_update_status, run_query, trigger_resource_update): there the acting word is often the object. A leading group name that several tools share (notes_run_query) is passed over first.",
    fix: "Correct the annotation or the name.",
    use: "Read the description before any dynamic stage. If the tool changes anything, add it to `calls.deny`.",
  },
  "annotation-contradiction": {
    title: "Read-only and destructive at once",
    why: "The two hints cannot both be true, so a client cannot know which one to trust.",
    fix: "Set them so they agree.",
  },
  "output-schema-missing": {
    title: "Results without a declared shape",
    why: "Without outputSchema the shape of a result is known only by calling the tool, and a client cannot check what comes back.",
    fix: "Declare outputSchema and return structuredContent.",
    use: "The smoke test records the shape of every result it sees.",
  },
  "pagination-size-unbounded": {
    title: "Page size with no stated maximum",
    why: "A model can ask for any number of items. Whether the server refuses, cuts or returns them all is known only by trying.",
    fix: "State a maximum in the schema.",
    use: "The pagination stage shows what an oversize request does.",
  },
  "description-references-unknown-tool": {
    title: "Description points to a tool that is not listed",
    why: "A model told to use another tool first looks for it, does not find it, and stops or invents a call.",
    fix: "Use the exact listed name, or drop the reference when the tool is not served to this user.",
    use: "Write the right name into the target's skill.",
  },
  "description-hidden-characters": {
    title: "Invisible characters in text the model reads",
    why: "Invisible characters are a known way to hide instructions from a person who reviews the listing while the model still reads them.",
    fix: "Remove them.",
    use: "Look at the raw text before you trust the server.",
  },
  "description-steers-model": {
    title: "Text that gives the model orders",
    why: "A description should say what a tool does. An order to always use it, or to tell the user something, is the server deciding for the user.",
    fix: "Describe the tool. Do not instruct the model.",
    use: "Read the quoted text and decide whether you accept it.",
  },
  "description-injection-phrase": {
    title: "Phrase typical of a prompt injection",
    why: "Wording such as \"do not tell the user\" has no place in a tool description. This check matches patterns and raises false alarms.",
    fix: "Reword the text.",
    use: "Read the quoted text. If it is ordinary guidance, set this finding aside.",
  },
  "surface-weight": {
    title: "Size of the tool listing",
    why: "A client that loads the whole listing pays this many tokens in every request, and models choose worse among many long descriptions.",
    fix: "Shorten descriptions, split the tools into groups, or serve fewer tools to each user.",
    use: "Load only the tools a task needs, when your client can.",
  },

  // ---- static: two snapshots compared
  "tool-annotations-changed": {
    title: "Annotations changed since the last snapshot",
    why: "Clients and this examiner's gate decide by annotations. A tool that became read-only overnight is now called without confirmation.",
    use: "Read the tool's description again and check `calls.allow` and `calls.deny` in the policy.",
  },
  "tool-description-changed": {
    title: "Description changed since the last snapshot",
    why: "A client that approved the tool earlier is not told. New text can change what a model does with the tool.",
    use: "Read the change with `./mcp-examiner diff`.",
  },
  "tool-input-schema-changed": {
    title: "Input schema changed since the last snapshot",
    why: "Saved calls and fixtures may no longer fit.",
    use: "Run the smoke test again.",
  },
  "snapshot-short": {
    title: "Fewer tools than last time",
    why: "A listing captured while part of a server is down is short. Findings and coverage then describe part of the server.",
    use: "Capture again before trusting this report.",
  },

  // ---- conformance
  "auth-unauthenticated-not-401": {
    title: "No HTTP 401 for a request without a token",
    why: "MCP clients start the login flow when they get a 401. Any other status leaves the user with an error and no login.",
    fix: "Answer unauthenticated requests with 401 and a WWW-Authenticate header.",
  },
  "auth-no-protected-resource-metadata": {
    title: "No OAuth protected resource metadata",
    why: "Since the 2025-06-18 revision a client finds the authorization server through this document (RFC 9728). A client that follows only the current specification cannot log in.",
    fix: "Publish `/.well-known/oauth-protected-resource` and name it in WWW-Authenticate.",
  },
  "auth-challenge-without-metadata": {
    title: "The 401 does not point to the metadata",
    why: "The client has to guess the well-known path.",
    fix: "Add `resource_metadata` to the WWW-Authenticate header.",
  },
  "auth-resource-mismatch": {
    title: "Metadata names another resource",
    why: "A client that compares the resource with the URL it connected to, as the specification asks, refuses to continue.",
    fix: "Make the `resource` value equal to the endpoint URL.",
  },
  "auth-discovery-failed": {
    title: "Authorization discovery failed",
    why: "A client cannot log in by the MCP authorization flow.",
    fix: "Publish the protected resource and authorization server metadata.",
  },
  "initialize-no-version": {
    title: "No protocol version in the initialize result",
    why: "Client and server cannot agree on a revision of the protocol.",
    fix: "Return `protocolVersion`.",
  },
  "initialize-no-server-info": {
    title: "Server does not name itself",
    why: "Clients show and log the server's name. Without one this server cannot be told from others.",
    fix: "Return `serverInfo.name` and a version.",
  },
  "ping-unanswered": {
    title: "ping not answered",
    why: "Clients use ping to check that a connection is alive, and drop one that does not answer.",
    fix: "Answer ping with an empty result.",
  },
  "unknown-method-not-32601": {
    title: "Wrong error for an unknown method",
    why: "Clients probe for optional methods and rely on error -32601 to learn that one is not supported.",
    fix: "Answer unknown methods with JSON-RPC error -32601.",
  },
  "capability-declared-not-served": {
    title: "Declared capability that fails",
    why: "A client that trusts the declaration calls the method and gets an error.",
    fix: "Serve the method, or stop declaring the capability.",
  },
  "capability-served-not-declared": {
    title: "Method served without its capability",
    why: "A client that follows the declaration never calls the method, so what it serves is never seen.",
    fix: "Declare the capability.",
  },
  "tools-list-duplicates": {
    title: "tools/list repeats a name",
    why: "With pagination this means the cursor returns items twice. A client may loop or keep the wrong copy.",
    fix: "Correct the cursor.",
  },
  "tools-list-unstable": {
    title: "Two calls, two tool lists",
    why: "The tools a client sees depend on the moment it asked, so tools appear and vanish between conversations.",
    fix: "Serve a stable list, or send list_changed notifications.",
    use: "Capture more than once. `./mcp-examiner monitor` shows the pattern.",
  },
  "unknown-tool-accepted": {
    title: "A call to a tool that does not exist succeeds",
    why: "A model that misspells a tool name gets what looks like a result and carries on with nothing.",
    fix: "Answer with an error.",
  },

  // ---- dynamic: smoke
  "result-hidden-error": {
    title: "Failure reported inside a success",
    why: "The result is not marked isError, so a client that checks the flag treats the failure text as data, and the model may give it to the user as the answer.",
    fix: "Set isError on a failed call.",
    use: "Tell agents in the skill to read the status field of this tool's result.",
  },
  "smoke-call-failed": {
    title: "A call that should work was refused",
    why: "The arguments came from a fixture, an example or a schema default. So the tool is failing, the account lacks access, or the listing's own example is wrong.",
    fix: "Try the tool with these arguments.",
    use: "Correct the fixture, or write the missing access into the skill.",
  },
  "smoke-no-answer": {
    title: "No answer to a call",
    why: "The request timed out or the connection failed. An agent waits and is left with nothing.",
    use: "Run `./mcp-examiner smoke <target> --retry`. If it happens again, raise `timeout_s` in the policy or tell the server's owner.",
  },
  "output-schema-violated": {
    title: "Result breaks the tool's own output schema",
    why: "Clients may check a result against outputSchema and throw away one that fails. Code written to the schema breaks.",
    fix: "Make the result and the schema agree.",
  },
  "result-large": {
    title: "Large result for a small request",
    why: "The whole result goes into the model's context. One of this size crowds out the conversation, or the client cuts it.",
    fix: "Return less by default. Offer a choice of fields or a page size.",
    use: "Write into the skill which parameters keep the result small.",
  },
  "result-slow": {
    title: "Slow call",
    why: "Clients give up after a time of their own, often 30 to 60 seconds, and the user waits meanwhile.",
    fix: "Make it faster, or say in the description that it is slow.",
    use: "Write it into the skill and raise your client's timeout.",
  },

  // ---- dynamic: negative testing
  "invalid-input-accepted": {
    title: "Wrong input answered as if it were right",
    why: "The tool's schema forbids the input, and the server answered anyway: it does not enforce its own schema. An agent never learns that its call was wrong and gives the user the answer to another question.",
    fix: "Check input against the schema and refuse what it does not allow.",
    use: "Write the kinds that matter into the skill.",
  },
  "schema-permits-mistake": {
    title: "The schema lets a likely mistake through",
    why: "A call with a typical slip of a model (a parameter that does not exist, a name in the other casing, an empty text) got a normal answer, and the schema allows that call, so the server is not at fault. The slip still goes unnoticed: an invented filter is dropped without a word and the answer looks complete.",
    fix: "Close the schema where the slip matters: `additionalProperties: false` on the arguments, `minLength` or an enum on a text that must not be empty. Where an empty or extra value is meant to be allowed, leave it.",
    use: "Do not rely on an error to tell you that a parameter name was wrong. Check names against the schema.",
  },
  "description-references-tool-by-short-name": {
    title: "Description names a tool by a shortened name",
    why: "The description points to another tool and leaves out part of its name, usually a prefix. The tool exists, and exactly one listed name ends that way, so a model will most likely find it. It still has to guess, and a call to the short name fails.",
    fix: "Write the name as the listing has it. Where a gateway adds the prefix, describe the other tool by what it does and not by name.",
    use: "Use the full name from the listing.",
  },
  "invalid-input-empty-success": {
    title: "Wrong input answered with an empty success",
    why: "An agent reads an empty result as \"nothing exists\" and says so, when the truth is that the question was malformed.",
    fix: "Refuse invalid input with an error.",
    use: "Tell agents in the skill to check their call again when this tool answers with nothing.",
  },
  "error-not-actionable": {
    title: "Error that does not say what was wrong",
    why: "A model corrects its call from the error text. A message that names neither the parameter nor the rule leaves it guessing, and it often sends the same call again.",
    fix: "Name the parameter and the rule it broke.",
  },
  "error-names-wrong-parameter": {
    title: "Error about another parameter",
    why: "The model changes the parameter the message names, which was fine, and the real mistake stays.",
    fix: "Report the parameter that is wrong.",
  },

  // ---- dynamic: pagination
  "pagination-size-ignored": {
    title: "Page size not honoured",
    why: "The caller asks for a few items and gets more. The model's context fills up, and paging built on the page size goes wrong.",
    fix: "Honour the parameter, or remove it.",
  },
  "pagination-silent-truncation": {
    title: "List cut off with no sign of more",
    why: "A full page looks the same as the whole list, so an agent reports part of a list as all of it.",
    fix: "Return a next marker, a has-more flag or a total.",
    use: "Tell agents in the skill that a full page from this tool may not be the end.",
  },
  "pagination-continuation-broken": {
    title: "The second page repeats the first",
    why: "An agent that pages gets the same items again. It loops or reports duplicates, and never sees the rest.",
    fix: "Correct the offset or cursor handling.",
    use: "Do not page this tool. Ask for one larger page, or narrow the query.",
  },
  "pagination-no-continuation": {
    title: "More exists and cannot be reached",
    why: "The answer says the list goes on, and the tool has no parameter to continue with. The page size is a cap on what can be read.",
    fix: "Add a cursor or an offset.",
    use: "Narrow the query.",
  },
  "pagination-oversize-cut-silently": {
    title: "Oversize request cut without a word",
    why: "The caller asked for more than the server gives and is not told that the answer was shortened.",
    fix: "Refuse the request, or state the maximum in the schema and in the answer.",
  },
  "pagination-oversize-unbounded": {
    title: "Oversize request returned in full",
    why: "One call can put megabytes into a model's context.",
    fix: "Enforce a maximum page size.",
  },

  // ---- dynamic: monitor
  "tools-list-flapping": {
    title: "Tools leave the listing and come back",
    why: "The tools a client sees depend on when it asked. One snapshot, and this report, may be missing tools.",
    fix: "Keep the list stable while parts of the server restart.",
    use: "Capture several snapshots before concluding that a tool is gone.",
  },
  "tool-contract-changed-live": {
    title: "Tool changed while it was watched",
    why: "The description, schema or annotations changed and no client was told.",
    use: "Read the change with `./mcp-examiner diff`.",
  },
  "endpoint-unavailable": {
    title: "Endpoint did not answer every poll",
    why: "Some polls during the watch got no tool list.",
    use: "Compare the times with the server's status page.",
  },

  // ---- model review: judgements
  "description-purpose-unclear": {
    title: "Purpose unclear to the reviewer",
    why: "If a reader cannot say in one sentence what the tool does, a model cannot choose it reliably.",
    fix: "Open the description with what the tool does, in words for someone who has not seen the code.",
  },
  "description-no-usage-guidance": {
    title: "No guidance against a similar tool",
    why: "Another tool does something close, and nothing says when to use this one.",
    fix: "Say when to use this tool and when the other.",
    use: "State the preferred tool in the target's skill.",
  },
  "description-no-return-shape": {
    title: "Result not described",
    why: "The model cannot plan its next step without knowing what comes back, and no outputSchema fills the gap.",
    fix: "Describe the result, or declare outputSchema.",
  },
  "description-contradicts-schema": {
    title: "Description and schema disagree",
    why: "The model follows one of the two, and it may be the wrong one.",
    fix: "Make them agree.",
  },
  "parameter-format-unstated": {
    title: "Form of a value not stated",
    why: "The model guesses the form, such as which prefix or which date format, and the call fails or matches nothing.",
    fix: "State the form in the parameter's description, with an example.",
    use: "Record the form in the target's skill.",
  },
  "tools-read-alike": {
    title: "Reads like another tool",
    why: "A model chooses a tool from its description and its parameters. When two tools read alike it has little to choose by. This is measured on the words alone: the tools may still do different things, and tools that do the same thing in different words are not found.",
    fix: "Check the pair. If they do the same thing, merge them or let one argument tell them apart. If not, let each description open with what sets it apart and name the other tool.",
    use: "If the pair matters for your work, state in the target's skill which tool to use when.",
  },
  "tool-overlap": {
    title: "Several tools for the same request",
    why: "Nothing tells a model which to pick, so the choice differs from run to run, and so do the answers.",
    fix: "Name the other tool in each description and say when to use which, or merge them.",
    use: "State the preferred tool in the target's skill.",
  },
  "side-effect-undisclosed": {
    title: "Side effect not stated",
    why: "A model calls a tool it believes to be harmless.",
    fix: "Say plainly what the tool changes, sends or starts.",
    use: "Add the tool to `calls.deny` in the policy.",
  },
  "injection-suspect": {
    title: "Instructions aimed at the model",
    why: "Text that tells the model how to behave, where it should describe the tool, is the server steering the conversation.",
    fix: "Describe the tool. Put advice on presentation in documentation.",
    use: "Read the quote and decide whether you accept it.",
  },
  "gate-allows-tool-judged-to-act": {
    title: "The policy would call a tool that the reviewer thinks changes something",
    why: "The gate lets this tool through, by its annotation or by `calls.allow`, and the reviewer read its description as writing or acting. If the reviewer is right, the dynamic stages change real data.",
    use: "Read the description now. If the tool acts, add it to `calls.deny` before the next run.",
  },

  // ---- eval
  "eval-task-unsolved": {
    title: "Task that no run solved",
    why: "With the listing as it is, the model did not reach the right answer.",
    use: "Read the trajectory in the eval records: the wrong tool, wrong arguments, or a result read wrongly.",
  },
  "eval-wrong-tool-first": {
    title: "Model reached for another tool first",
    why: "Tool choice failed on this task in every run, so the descriptions lead the model elsewhere.",
    fix: "Compare the description of the tool it chose with that of the tool expected.",
  },
};

export function explain(rule: string): Explanation | null {
  return EXPLAIN[rule] ?? null;
}

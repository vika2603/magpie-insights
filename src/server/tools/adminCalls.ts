// The calls of magpie's management API (POST /v1/magpie/admin/<call>) change_magpie may plan as they are, read from the
// source of magpie 0.1.5959. magpie ignores a field it does not know and takes a missing one for empty, which lifts a
// key's restriction or switches a group off, so a body is checked here before its card shows. Left out are the calls
// another tool plans, those that take or answer a secret, and `save`, which clears whatever it is not sent.

import { t } from "../../shared/i18n.ts";
import { isRecord } from "../../shared/json.ts";
import type { ActionSubjectKind } from "../../shared/types.ts";
import type { Magpie } from "../magpie.ts";
import { listText, onOff, rowIf } from "./change.ts";
import type { ChangeDraft } from "./types.ts";

/*
 * One call a line, then its fields: `name:kind`, or `name=kind` for one that magpie's answers hold under the same name,
 * which the card shows before and after. A field after `?` may be left out, one of them at least being sent.
 * Kinds: text, number, flag, list, map, or the words it takes, an empty one last where empty clears the setting.
 */
const CALLS = `
gateway-keys/rename-key key:text name=text
gateway-keys/on-key key:text
gateway-keys/off-key key:text
gateway-keys/remove-key key:text
gateway-keys/move-key key:text index:number
gateway-keys/aliases-key key:text aliases=map
gateway-keys/mcp-key key:text mcp=list
gateway-keys/kinds-key key:text kinds=flag
gateway-keys/tier-key key:text serviceTier=standard|fast|ultrafast|
gateway-keys/routing-key key:text routing=smart|order|drain|pace-drain|rotate|usage|pace|weight|free|fast|cheap|expiring|free-cheap|fit|
gateway-keys/redact-key key:text redact=on|off|
routing-groups/switch id:text on:flag
routing-groups/arrange order:list
routing-groups/show id:text
routing-groups/refind id:text
routing-groups/update id:text ? off=list accounts=list keys=list redact=on|off|follow firstToken=number patience=number sink=flag noSink=flag effortMaps=map affinity=session|turn|off|strict| classifier=text classifierMore=list classifyPrompt=text intentSure=number effort=auto| ultra=list standard=list note=text
provider/affinity id:text affinity=session|turn|off|strict|
provider/sink id:text sink=flag
provider/usefirst id:text useFirst=flag
provider/agentaccount id:text agent:text account:text
provider/arrange id:text accountOrder:list
provider/accountname id:text account:text alias:text
provider/accountmodels id:text account:text allow:list
provider/budget id:text period:day|week|month spend:map
provider/keyownbalance id:text account:text balance:number currency:usd|cny
provider/keybalancerefill id:text account:text refill:map
provider/name id:text model:text modelName:text
provider/efforts id:text model:text efforts:list
provider/images id:text model:text images:flag
keys/use id:text ref:text
keys/on id:text ref:text
keys/off id:text ref:text hours:number
keys/remove id:text ref:text
keys/rename id:text ref:text name=text
keys/protocol id:text ref:text protocol=chat|responses|anthropic|gemini|
keys/weight id:text ref:text weight=number
keys/plan id:text ref:text plan=text
login/on agent:text user:text
login/off agent:text user:text hours:number
login/forget-many agent:text users:list
`;

interface Field {
  name: string;
  kind: string;
  /** magpie's answers hold it under the same name. */
  shown: boolean;
  optional: boolean;
}

const FIELDS: ReadonlyMap<string, readonly Field[]> = new Map(
  CALLS.trim()
    .split("\n")
    .map((line) => {
      const [call, ...rest] = line.split(" ");
      const from = rest.indexOf("?");
      const fields = rest.flatMap((raw, i): Field[] => {
        if (raw === "?") return [];
        const [, name, sep, kind] = /^(\w+)([:=])(.*)$/.exec(raw) as RegExpExecArray;
        return [{ name, kind, shown: sep === "=", optional: from >= 0 && i > from }];
      });
      return [call, fields];
    }),
);

/** The calls and their fields, for the guide the model reads. */
export const ADMIN_CALLS = CALLS.trim();

const KINDS: Readonly<Record<string, (v: unknown) => boolean>> = {
  text: (v) => typeof v === "string",
  number: (v) => typeof v === "number" && Number.isFinite(v),
  flag: (v) => typeof v === "boolean",
  list: (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && x !== ""),
  map: isRecord,
};

const holds = ({ kind }: Field, v: unknown): boolean =>
  KINDS[kind] ? KINDS[kind](v) : typeof v === "string" && kind.split("|").includes(v);

/** The fields of the body that name what a call acts on, as opposed to what it sets. */
const NAMES_IT = new Set(["key", "id", "ref", "agent", "account", "user", "users", "model"]);

/** Checks a call and its body as magpie would not: throws with what is wrong, for the model to send it again. */
export function checkCall(call: string, body: unknown): readonly Field[] {
  const fields = FIELDS.get(call);
  if (!fields)
    throw new Error(
      `"${call}" is not a call this tool plans. Another tool may plan the change; read_guide management-api lists the calls.`,
    );
  if (!isRecord(body)) throw new Error("body must be an object with the call's fields");
  const takes = fields.map((f) => `${f.name} (${f.kind}${f.optional ? ", optional" : ""})`).join(", ");
  const unknown = Object.keys(body).filter((k) => !fields.some((f) => f.name === k));
  if (unknown.length) throw new Error(`${call} has no field ${unknown.join(", ")}. It takes: ${takes}`);
  const wrong = fields.filter((f) => (f.name in body ? !holds(f, body[f.name]) : !f.optional));
  if (wrong.length)
    throw new Error(`Missing or wrong: ${wrong.map((f) => f.name).join(", ")}. ${call} takes: ${takes}`);
  if (fields.some((f) => f.optional) && !fields.some((f) => f.optional && f.name in body))
    throw new Error(`Give at least one field to change. ${call} takes: ${takes}`);
  return fields;
}

/** What a call acts on, by the name the page shows it by, and magpie's record of it now. */
interface CallObject {
  kind: ActionSubjectKind;
  name: string;
  /** Null when magpie has no list to find it in. */
  record: Record<string, unknown> | null;
}

type Named = Record<string, unknown> & { id?: string; name?: string };

async function listOf(magpie: Pick<Magpie, "adminRead">, path: string, field: string): Promise<Named[]> {
  const answer = await magpie.adminRead<Record<string, Named[] | undefined>>(path);
  return answer[field] || [];
}

/** Reads what a call acts on; throws when magpie has nothing by that id. */
export async function objectOf(
  magpie: Pick<Magpie, "adminRead">,
  call: string,
  body: Record<string, unknown>,
): Promise<CallObject> {
  const area = call.slice(0, call.indexOf("/"));
  const found = (list: Named[], id: unknown, what: string): Named => {
    const hit = list.find((x) => x.id === id);
    if (!hit) throw new Error(`magpie has no ${what} with the id ${JSON.stringify(id)}`);
    return hit;
  };
  if (area === "gateway-keys") {
    const key = found(await listOf(magpie, "gateway-keys", "keys"), body.key, "gateway key");
    return { kind: "key", name: key.name || String(body.key), record: key };
  }
  if (area === "routing-groups") {
    if (!("id" in body)) return { kind: "routingGroup", name: t("All"), record: null };
    const group = found(await listOf(magpie, "routing-groups", "groups"), body.id, "routing group");
    return { kind: "routingGroup", name: group.name || String(body.id), record: group };
  }
  if (area === "login") return { kind: "account", name: String(body.user ?? body.agent), record: null };
  const provider = found(await listOf(magpie, "providers", "providers"), body.id, "provider");
  const name = provider.name || String(body.id);
  if (area !== "keys") return { kind: "provider", name, record: provider };
  const key = found((provider.keyList as Named[] | undefined) || [], body.ref, `key of ${name}`);
  return { kind: "provider", name: `${name} · ${key.name || body.ref}`, record: key };
}

/** A field's value on the card. magpie leaves a field at its zero value out of its answers. */
function shownValue({ kind }: Field, v: unknown): string {
  if (kind === "flag") return onOff(v === true);
  if (Array.isArray(v)) return listText(v.map(String));
  if (v === undefined || v === null || v === "") return t("Not set");
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/** What a call changes, a row a field, with magpie's value now where its answer has the field, and those values. */
export function rowsOf(
  fields: readonly Field[],
  body: Record<string, unknown>,
  record: CallObject["record"],
): Pick<ChangeDraft, "rows" | "basis"> {
  const sets = fields.filter((f) => f.name in body && !NAMES_IT.has(f.name));
  const read = (f: Field): boolean => record !== null && f.shown;
  const known = sets.filter(read);
  return {
    rows: sets.flatMap((f) =>
      rowIf(f.name, read(f) ? shownValue(f, record?.[f.name]) : null, shownValue(f, body[f.name])),
    ),
    ...(known.length ? { basis: known.map((f) => record?.[f.name] ?? null) } : {}),
  };
}

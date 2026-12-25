// Why a request went to the account it did, as the page shows it under a request's details (format=request-route): by
// magpie's own record of its routing.

/** An account, key or provider a request was weighed on. */
export interface RouteSeat {
  /** Its account as the account dimension has it, and by its own name. */
  accountId: string;
  account: string;
  provider: string;
  model: string;
  /** Share of its quota used when the request came, in percent; null when it was not known. */
  used: number | null;
  /** Resting after a failure when the request came, until then. */
  restUntil?: string;
  /** Why it was left out, by magpie's code; none for one that was to be tried. */
  left?: string;
}

export interface RouteTry {
  accountId: string;
  account: string;
  provider: string;
  model: string;
  /** Whether it answered; one that did not was handed on to the next. */
  ok: boolean;
  status: number;
  error: string;
  ms: number;
}

export interface RequestRoute {
  /** magpie no longer has the record. */
  gone?: true;
  /** Whether the request stayed with who answered its conversation last, and why or why not, by magpie's code. */
  kept?: { kept: boolean; why: string };
  tries: RouteTry[];
  /** Whom it was to be tried on, in that order, before the first try. */
  order: RouteSeat[];
  /** Who was left out. */
  left: RouteSeat[];
}

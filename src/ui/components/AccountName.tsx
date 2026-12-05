// An upstream account as the page names it (ui/accountNames.ts), for the views' tables, lists and panels.
import { accountLabel, accountTip } from "../accountNames";

/** An account by its alias, with its own name in the tooltip; `block` where it takes a line of its own. */
export function AccountName({
  id,
  raw,
  beside = false,
  block = false,
  className,
}: {
  id: string;
  raw: string;
  /** Its provider shows next to it. */
  beside?: boolean;
  block?: boolean;
  className?: string;
}) {
  const Tag = block ? "div" : "span";
  return (
    <Tag className={className} title={accountTip(id, raw, beside)}>
      {accountLabel(id, raw, beside)}
    </Tag>
  );
}

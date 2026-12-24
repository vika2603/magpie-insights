import { VIEW_NAMES } from "../shared/constants";
import { t } from "../shared/i18n";
import type { ViewLink } from "../shared/types";

/** What the button that opens `link` says: "Open in Analysis". */
export const openText = ({ to }: ViewLink): string => t("Open in {view}", { view: t(VIEW_NAMES[to.view] ?? "") });

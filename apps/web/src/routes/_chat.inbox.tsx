import { createFileRoute } from "@tanstack/react-router";

import { CoreInboxPage } from "../components/inbox/CoreInboxPage";
import type { InboxFilterTab } from "../components/inbox/inboxLogic";

function parseInboxTab(raw: unknown): InboxFilterTab | undefined {
  if (raw === "actionable" || raw === "approvals" || raw === "unknown" || raw === "history") {
    return raw;
  }
  return undefined;
}

export const Route = createFileRoute("/_chat/inbox")({
  validateSearch: (raw: Record<string, unknown>): { tab?: InboxFilterTab } => {
    const tab = parseInboxTab(raw.tab);
    return tab !== undefined ? { tab } : {};
  },
  component: InboxRouteComponent,
});

function InboxRouteComponent() {
  const { tab } = Route.useSearch();
  return <CoreInboxPage initialTab={tab} />;
}

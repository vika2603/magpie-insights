import type React from "react";

/* Stand-ins shaped like each view's real layout, so the page does not jump when the data arrives. */

function Bar({ w, h = 10 }: { w: number | string; h?: number }) {
  return <span className="skeleton" style={{ width: w, height: h }} />;
}

function Head({ title = 150, note = 0 }: { title?: number; note?: number }) {
  return (
    <div className="subscription-head">
      <Bar w={title} h={13} />
      {note > 0 && <Bar w={note} h={9} />}
    </div>
  );
}

/** Table rows: one bar per column, the first one wider. */
function Rows({ n, cols = 6 }: { n: number; cols?: number }) {
  return (
    <div className="sk-rows">
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="sk-row">
          {Array.from({ length: cols }, (_, c) => (
            <Bar key={c} w={c === 0 ? "22%" : `${(70 / (cols - 1)) * (0.6 + ((i + c) % 3) * 0.15)}%`} />
          ))}
        </div>
      ))}
    </div>
  );
}

function Card({ children }: { children: React.ReactNode }) {
  return <section className="subscription-card sk-card">{children}</section>;
}

function Usage() {
  return (
    <>
      <div className="kpis">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="subscription-card kpi-card sk-kpi">
            <Bar w="52%" h={20} />
            <Bar w="40%" h={9} />
            <Bar w="78%" h={9} />
          </div>
        ))}
      </div>
      <Card>
        <Head title={170} note={240} />
        <div className="trend-split">
          <Bar w="100%" h={300} />
          <div className="sk-rows">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="sk-rank">
                <Bar w={`${70 - i * 8}%`} h={9} />
                <Bar w="100%" h={4} />
              </div>
            ))}
          </div>
        </div>
      </Card>
      <Card>
        <Head title={190} note={160} />
        <Rows n={6} cols={8} />
      </Card>
    </>
  );
}

/** The hub's strip, right-now line and panels, in the hub's own boxes (hub.css). */
function Hub() {
  const panel = (lines: number, bars = 0) => (
    <section className="subscription-card hub-panel">
      <Head title={110} note={40} />
      <div className="hub-body">
        <Bar w="46%" h={15} />
        {Array.from({ length: lines }, (_, i) => (
          <Bar key={i} w={`${72 - i * 14}%`} />
        ))}
        {bars > 0 && (
          <div className="hub-bars">
            {Array.from({ length: bars }, (_, i) => (
              <span key={i} className="skeleton hub-sk-bar" />
            ))}
          </div>
        )}
      </div>
    </section>
  );
  return (
    <div className="hub">
      <section className="subscription-card hub-needs sk-needs">
        <Bar w={180} h={13} />
        <Bar w="64%" />
        <Bar w="52%" />
      </section>
      <div className="hub-now">
        <Bar w={320} />
      </div>
      <div className="hub-grid">
        <div className="hub-main">
          <div className="hub-cell" style={{ "--span-2": 2 } as React.CSSProperties}>
            <section className="subscription-card hub-panel">
              <Head title={90} note={40} />
              <div className="sk-stats">
                {[0, 1, 2, 3].map((i) => (
                  <span key={i}>
                    <Bar w={64} h={9} />
                    <Bar w={96} h={17} />
                  </span>
                ))}
              </div>
              <Bar w="100%" h={96} />
            </section>
          </div>
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="hub-cell" style={{ "--span-2": 1 } as React.CSSProperties}>
              {panel(i < 2 ? 0 : 1, i < 3 ? 3 : 0)}
            </div>
          ))}
        </div>
        <div className="hub-side">
          <section className="subscription-card hub-panel">
            <Head title={90} note={160} />
            <Rows n={5} cols={2} />
          </section>
          <section className="subscription-card hub-panel hub-events">
            <Head title={110} />
            <Rows n={8} cols={2} />
          </section>
        </div>
      </div>
    </div>
  );
}

function Requests() {
  return (
    <Card>
      <Head title={170} note={260} />
      <div className="sk-stats">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <span key={i}>
            <Bar w={64} h={14} />
            <Bar w={84} h={8} />
          </span>
        ))}
      </div>
      <Rows n={10} cols={8} />
    </Card>
  );
}

function Anomalies() {
  return (
    <>
      <Card>
        <Head title={200} />
        <Rows n={2} cols={3} />
      </Card>
      <Card>
        <Head title={120} />
        <Bar w="60%" h={14} />
        <Bar w="100%" h={100} />
      </Card>
      <Card>
        <Head title={90} note={300} />
        <Rows n={6} cols={5} />
      </Card>
      <Card>
        <Head title={110} />
      </Card>
    </>
  );
}

/** List rows at the heights of the real ones (.acct-row), so nothing moves when the accounts arrive. */
function ListRows({ n }: { n: number }) {
  return (
    <section className="subscription-card acct-list">
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="acct-row sk-acct-row">
          <span />
          <span className="skeleton sk-dot" />
          <Bar w={`${46 - (i % 3) * 7}%`} />
          <Bar w="80%" h={5} />
          <Bar w="80%" h={5} />
          <Bar w="60%" />
        </div>
      ))}
    </section>
  );
}

function Accounts() {
  return (
    <>
      <div className="kpis acct-tiles">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="subscription-card acct-tile">
            <Bar w="40%" h={18} />
            <Bar w="55%" h={10} />
            <Bar w="75%" h={11} />
          </div>
        ))}
      </div>
      <div className="section">
        <Bar w={90} h={12} />
      </div>
      <ListRows n={10} />
      <div className="section">
        <Bar w={70} h={12} />
      </div>
      <ListRows n={4} />
    </>
  );
}

function Analysis() {
  return (
    <Card>
      <Head title={180} note={280} />
      <Rows n={9} cols={9} />
    </Card>
  );
}

function Assistant() {
  return (
    <div className="ai-inner">
      <div className="ai-empty">
        <Bar w={110} h={10} />
        <div className="ai-quick-list">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="sk-quick">
              <Bar w="45%" h={11} />
              <Bar w="80%" h={9} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

const SHAPES: Record<string, () => React.ReactNode> = {
  overview: Hub,
  usage: Usage,
  analysis: Analysis,
  requests: Requests,
  accounts: Accounts,
  anomalies: Anomalies,
  ai: Assistant,
};

/** The tabs over the filter bar of a view that has them. */
export function TabsSkeleton({ view }: { view: string }) {
  if (view !== "requests" && view !== "analysis") return null;
  return <div className="view-tabs skeleton" style={{ width: view === "requests" ? 270 : 340 }} />;
}

/** The body of a view the page has not loaded yet; the view's filter bar is drawn by the caller. */
export function ViewSkeleton({ view }: { view: string }) {
  const Shape = SHAPES[view] || Usage;
  return (
    <div className="sk-body" data-skeleton={view}>
      <Shape />
    </div>
  );
}

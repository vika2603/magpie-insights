import React from "react";
import { t } from "../../shared/i18n";
import {
  Badge,
  BrandDot,
  BurnSpark,
  brandOf,
  Card,
  ErrCount,
  HitRate,
  LimitWindow,
  QuotaWindow,
} from "../components/Primitives";
import { fmtAgo, fmtClock, fmtCount, fmtModelList, fmtMoney, fmtPct, fmtUntil, listSep } from "../format";

export interface AccountsViewProps {
  state: any;
  acctState: string;
  showUnlimited: boolean;
  onToggleUnlimited: () => void;
  onGo: (changes: Record<string, any>) => void;
  onAskAi: (prompt: string) => void;
  onCopy: (text: string, btn: HTMLElement | null, what: string) => void;
  onOpenSettings: () => void;
}

export function AccountsView({
  state,
  acctState,
  showUnlimited,
  onToggleUnlimited,
  onGo,
  onAskAi,
  onCopy,
  onOpenSettings,
}: AccountsViewProps) {
  const d = state.data;
  const key = state.filter?.callerKey;

  const matchState = (a: any) => {
    if (acctState === "alert") return (a.quota && a.quota.status !== "ok") || a.recentErrors >= 3;
    if (acctState === "cooldown") return Boolean(a.cooldownUntil);
    if (acctState === "inactive") return a.state === "disabled" || a.state === "removed";
    return true;
  };
  const shownAccounts = (d.accounts || []).filter(matchState);

  const renderResetNode = (w: any) => {
    const parts: React.ReactNode[] = [];
    if (w.resetsAt) {
      parts.push(
        <span key="r">{t("{time} 重置 · {until}", { time: fmtClock(w.resetsAt), until: fmtUntil(w.resetsAt) })}</span>,
      );
    }
    if (w.status !== "ok" && w.note) {
      parts.push(
        <span key="n" className="quota-pace over">
          {w.note}
        </span>,
      );
    }
    if (!parts.length) return null;
    return parts.map((p, idx) => (
      <React.Fragment key={idx}>
        {idx > 0 && " · "}
        {p}
      </React.Fragment>
    ));
  };

  const renderKeysSection = () => {
    if (!d.hasAdmin) {
      return (
        <Card>
          <div className="quota-reset">
            <span>
              {t("配置管理 Key 后，这里会显示每个网关 Key 的限额、花费、可用账号以及本时段零调用的 Key。")}{" "}
              <button type="button" className="text action" onClick={onOpenSettings}>
                {t("打开插件设置 →")}
              </button>
            </span>
          </div>
        </Card>
      );
    }
    if (d.keysError) {
      return (
        <Card>
          <div className="bad">{t("读取网关 Key 失败：{error}", { error: d.keysError })}</div>
        </Card>
      );
    }

    const list = (d.keys || []).filter((k: any) => !key || k.id === key);
    const limited = list.filter((k: any) => (k.limits || []).some((l: any) => l.costLimit));
    const unlimited = list.filter((k: any) => !(k.limits || []).some((l: any) => l.costLimit));
    const idleList = (d.idle || []).filter((k: any) => !key || k.id === key);

    const renderKeyRow = (k: any) => {
      const costLimits = (k.limits || []).filter((l: any) => l.costLimit);
      return (
        <tr key={k.id}>
          <td>
            <a style={{ cursor: "pointer" }} onClick={() => onGo({ view: "overview", callerKey: k.id })}>
              {k.name}
            </a>{" "}
            {k.off && <Badge kind="off">{t("已停用")}</Badge>}
            {k.admin && <Badge kind="ctx">{t("可管理")}</Badge>}
            {!k.periodCalls && <Badge kind="off">{t("本时段无调用")}</Badge>}
            <div className="faint mono">{k.masked}</div>
          </td>
          <td className="n">
            {fmtMoney(k.periodCost)}
            <div className="faint">{t("{n} 次", { n: fmtCount(k.periodCalls) })}</div>
          </td>
          <td className="limit">
            {costLimits.length > 0 ? (
              costLimits.map((l: any, idx: number) => <LimitWindow key={idx} limit={l} />)
            ) : (
              <span className="faint">{t("未设限额")}</span>
            )}
          </td>
          <td className="n">{fmtMoney(k.spend?.today?.cost)}</td>
          <td className="n">{fmtMoney(k.spend?.month?.cost)}</td>
          <td className="n">{fmtMoney(k.spend?.total?.cost)}</td>
          <td>
            <div className="msg">
              {k.accounts?.length ? k.accounts.join(listSep()) : <span className="faint">{t("全部账号")}</span>}
            </div>
            <div className="msg mono faint">{fmtModelList(k.models, t("全部模型"))}</div>
          </td>
          <td className="n">{k.maxConcurrency ?? "—"}</td>
          <td>
            <button type="button" className="text" onClick={(e) => onCopy(k.name, e.currentTarget, t("Key 名称"))}>
              {t("复制名称")}
            </button>
          </td>
        </tr>
      );
    };

    return (
      <>
        <Card
          head={
            <>
              <b>{t("Key 限额进度与并发配置")}</b>
              <span className="plan">
                {t("{n} 个设了预算限额；「本时段」随上方时间范围，限额和今日、本月、累计按 Key 自己的周期计", {
                  n: fmtCount(limited.length),
                })}
              </span>
            </>
          }
        >
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>{t("网关 Key")}</th>
                  <th className="n">{t("本时段")}</th>
                  <th>{t("预算限额进度")}</th>
                  <th className="n">{t("今日")}</th>
                  <th className="n">{t("本月")}</th>
                  <th className="n">{t("累计")}</th>
                  <th>{t("账号与模型范围")}</th>
                  <th className="n">{t("并发上限")}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {limited.length > 0 ? (
                  limited.map(renderKeyRow)
                ) : (
                  <tr>
                    <td colSpan={9} className="faint">
                      {t("没有设预算限额的 Key")}
                    </td>
                  </tr>
                )}
                {unlimited.length > 0 && showUnlimited && unlimited.map(renderKeyRow)}
                {unlimited.length > 0 && (
                  <tr>
                    <td colSpan={9}>
                      <button type="button" className="text" onClick={onToggleUnlimited}>
                        {showUnlimited
                          ? t("收起未设限额的 Key")
                          : t("展开未设限额的 Key（{n}）", { n: unlimited.length })}
                      </button>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>

        <Card
          head={
            <>
              <b>{t("本时段零调用的 Key")}</b>
              {idleList.length > 0 && (
                <span className="plan">
                  {t("最后一次调用只查最近 {n} 天，被本地拦截的不算", { n: state.ledger?.keepDays || "" })}
                </span>
              )}
            </>
          }
        >
          {idleList.length > 0 ? (
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th>{t("网关 Key")}</th>
                    <th />
                    <th className="n">{t("最后一次调用")}</th>
                  </tr>
                </thead>
                <tbody>
                  {idleList.map((k: any) => (
                    <tr
                      key={k.id}
                      style={{ cursor: "pointer" }}
                      onClick={() => onGo({ view: "overview", callerKey: k.id })}
                    >
                      <td>
                        {k.name} {k.off && <Badge kind="off">{t("已停用")}</Badge>}
                      </td>
                      <td className="mono faint">{k.masked}</td>
                      <td className="n">
                        {k.last ? (
                          `${fmtClock(k.last)} · ${fmtAgo(k.last)}`
                        ) : (
                          <span className="faint">{t("最近 {n} 天没有调用", { n: state.ledger?.keepDays || "" })}</span>
                        )}
                        {k.lastRejected && (
                          <div className="warn-text">
                            {t("{time} 有请求被本地拦截", { time: fmtClock(k.lastRejected) })}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="quota-reset">
              <span>{t("本时段所有现存 Key 都有调用")}</span>
            </div>
          )}
        </Card>
      </>
    );
  };

  return (
    <>
      <div className="section">
        <span className="label">
          {t("上游账号（{shown} / {total}）", {
            shown: fmtCount(shownAccounts.length),
            total: fmtCount((d.accounts || []).length),
          })}
        </span>
        <span className="faint">{t("点卡片右上角按钮可下钻该账号的用量、失败或明细")}</span>
      </div>

      <div className="accounts">
        {shownAccounts.length > 0 ? (
          shownAccounts.map((a: any) => {
            const w = a.quota;
            const otherWindows = (a.windows || []).slice(1);
            const brand = brandOf(a.providerName || a.provider);
            const byKey: any[] = a.byKey || [];
            const topKeys = byKey.slice(0, 3);
            const restKeys = byKey.slice(3);
            const askAcct = t(
              "帮我检查上游账号 {account} 的当前额度余量、消耗归因和报错情况，如果压力过大请给出具体的网关 Key 分流或账号窗口限额方案并生成待确认卡片。",
              { account: a.alias ? t("{id}（{alias}）", { id: a.id, alias: a.alias }) : a.id },
            );
            return (
              <Card
                key={a.id}
                className="acct-card"
                style={{ ["--acct-brand" as string]: brand.color }}
                head={
                  <>
                    <BrandDot name={a.providerName || a.provider} />
                    <b>{a.providerName}</b>
                    {a.plan && (
                      <span className="plan-pill" style={{ background: brand.soft, color: brand.color }}>
                        {a.plan}
                      </span>
                    )}
                    {a.cooldownUntil && (
                      <Badge kind="warn" title={t("冷却至 {time}", { time: fmtClock(a.cooldownUntil) })}>
                        {t("冷却中")}
                        {fmtUntil(a.cooldownUntil) ? ` · ${fmtUntil(a.cooldownUntil)}` : ""}
                      </Badge>
                    )}
                    {a.state === "disabled" && <Badge kind="off">{t("已停用")}</Badge>}
                    {a.state === "removed" && <Badge kind="off">{t("已移除")}</Badge>}
                    {a.recentErrors >= 3 && (
                      <Badge kind="danger" title={a.recentErr || t("近 1 小时上游失败")}>
                        {t("1h 报错 {n}", { n: fmtCount(a.recentErrors) })}
                      </Badge>
                    )}
                    <div className="acct-actions">
                      <button
                        type="button"
                        className="text"
                        onClick={() => onGo({ view: "overview", account: a.id, provider: null, callerKey: null })}
                      >
                        {t("用量")}
                      </button>
                      <button
                        type="button"
                        className="text"
                        onClick={() => onGo({ view: "anomalies", account: a.id, provider: null, callerKey: null })}
                      >
                        {t("失败")}
                      </button>
                      <button
                        type="button"
                        className="text"
                        onClick={() =>
                          onGo({
                            view: "requests",
                            account: a.id,
                            provider: null,
                            callerKey: null,
                            mode: "records",
                          })
                        }
                      >
                        {t("明细")}
                      </button>
                      <button
                        type="button"
                        className="text"
                        title={t("让 AI 排查该账号额度与分流方案")}
                        onClick={() => onAskAi(askAcct)}
                      >
                        AI
                      </button>
                    </div>
                  </>
                }
              >
                <div className="acct-identity">
                  {a.alias ? (
                    <>
                      <span className="acct-alias-main" title={a.alias}>
                        {a.alias}
                      </span>
                      <span className="acct-email-sub" title={a.account || ""}>
                        {a.account || ""}
                      </span>
                    </>
                  ) : (
                    <span className="acct-alias-main" title={a.account || t("（默认）")}>
                      {a.account || t("（默认）")}
                    </span>
                  )}
                </div>

                <div className="acct-stats first">
                  <span className="stat-cost">
                    <b>{fmtMoney(a.cost)}</b>
                    {key ? t("该 Key 费用") : t("费用")}
                  </span>
                  <span>
                    <b>{fmtCount(a.calls)}</b>
                    {t("请求")}
                  </span>
                  <span>
                    <b>
                      <HitRate value={a.hitRate} />
                    </b>
                    {t("命中")}
                  </span>
                  <span>
                    <b>
                      <ErrCount n={a.errors} />
                    </b>
                    {t("失败")}
                  </span>
                </div>

                {byKey.length > 0 && (
                  <div className="acct-share-box">
                    <div className="share-stack" aria-label={t("本时段 Key 消耗分布")}>
                      {byKey.map((x: any, idx: number) => {
                        const col = `var(--s${(idx % 8) + 1})`;
                        return (
                          <i
                            key={x.id}
                            style={{
                              width: `${Math.max(2, Math.min(100, x.share * 100))}%`,
                              background: col,
                            }}
                            title={t("{name}：{cost} ({pct}) · 点击筛选", {
                              name: x.name,
                              cost: fmtMoney(x.cost),
                              pct: fmtPct(x.share, 0),
                            })}
                            onClick={() =>
                              onGo({
                                view: "overview",
                                callerKey: x.id,
                                provider: null,
                                account: null,
                              })
                            }
                          />
                        );
                      })}
                    </div>
                    <div className="share-chips">
                      {topKeys.map((x: any, idx: number) => (
                        <span
                          key={x.id}
                          className={`share-chip${x.id === key ? " cur" : ""}`}
                          title={t("{name}：{cost} ({pct})", {
                            name: x.name,
                            cost: fmtMoney(x.cost),
                            pct: fmtPct(x.share, 0),
                          })}
                          onClick={() =>
                            onGo({
                              view: "overview",
                              callerKey: x.id,
                              provider: null,
                              account: null,
                            })
                          }
                        >
                          <i className="brand-dot" style={{ background: `var(--s${(idx % 8) + 1})` }} />
                          <span className="k">{x.name}</span>
                          <span className="v">{fmtPct(x.share, 0)}</span>
                        </span>
                      ))}
                    </div>
                    {(restKeys.length > 0 || a.moreKeys > 0) && (
                      <details className="share-more">
                        <summary>{t("+{n} 个 Key", { n: restKeys.length + (a.moreKeys || 0) })}</summary>
                        <div className="share-chips" style={{ marginTop: 4 }}>
                          {restKeys.map((x: any, idx: number) => (
                            <span
                              key={x.id}
                              className={`share-chip${x.id === key ? " cur" : ""}`}
                              title={t("{name}：{cost} ({pct})", {
                                name: x.name,
                                cost: fmtMoney(x.cost),
                                pct: fmtPct(x.share, 0),
                              })}
                              onClick={() =>
                                onGo({
                                  view: "overview",
                                  callerKey: x.id,
                                  provider: null,
                                  account: null,
                                })
                              }
                            >
                              <i className="brand-dot" style={{ background: `var(--s${((idx + 3) % 8) + 1})` }} />
                              <span className="k">{x.name}</span>
                              <span className="v">
                                {fmtMoney(x.cost)} · {fmtPct(x.share, 0)}
                              </span>
                            </span>
                          ))}
                        </div>
                      </details>
                    )}
                  </div>
                )}

                {a.balance && (
                  <div className="quota-labels" style={{ marginTop: 8 }}>
                    <span className="quota-name">{t("余额")}</span>
                    <span className="quota-n ok">{a.balance}</span>
                  </div>
                )}

                <div className="acct-spacer" />

                {w && (
                  <div className="acct-quota">
                    <QuotaWindow name={w.name} usedPct={w.used} elapsed={w.elapsed} reset={renderResetNode(w)} />
                    {(w.curve?.length >= 2 || w.etaAt) && (
                      <div className="burn-row">
                        <BurnSpark curve={w.curve} status={w.status} />
                        <span>
                          {w.etaAt ? (
                            <span className="warn-text">
                              {t("预计 {time}（{until}）打满", { time: fmtClock(w.etaAt), until: fmtUntil(w.etaAt) })}
                            </span>
                          ) : (
                            t("周期走势")
                          )}
                        </span>
                      </div>
                    )}
                    {otherWindows.length > 0 && (
                      <details className="acct-win-toggle">
                        <summary>{t("其余 {n} 个额度窗口", { n: otherWindows.length })}</summary>
                        <div className="acct-win-list">
                          {otherWindows.map((ow: any, idx: number) => (
                            <QuotaWindow
                              key={ow.name + idx}
                              name={ow.name}
                              usedPct={ow.used}
                              elapsed={ow.elapsed}
                              reset={renderResetNode(ow)}
                            />
                          ))}
                        </div>
                      </details>
                    )}
                  </div>
                )}
              </Card>
            );
          })
        ) : (
          <Card>
            <span className="faint">{t("当前条件下没有匹配的账号")}</span>
          </Card>
        )}
      </div>

      <div className="section">
        <span className="label">{t("网关 Key")}</span>
      </div>
      {renderKeysSection()}
    </>
  );
}

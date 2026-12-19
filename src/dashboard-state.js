// Dashboard payload normalizers + per-section load state.
//
// The dashboard must never disappear because one endpoint failed or
// returned a partial shape: every section normalizes whatever arrived
// into a safe shape (arrays stay arrays, numbers stay finite or null),
// and a failed reload keeps the last good data while surfacing the
// error with a retry, instead of blanking the screen.
const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const arr = v => (Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : []);
const num = v => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const count = v => num(v) ?? 0;

export function normalizeDashboard(raw) {
  const d = obj(raw), deals = obj(d.deals);
  return {
    leads: count(d.leads),
    deals: {n: count(deals.n), amount: count(deals.amount)},
    won: count(d.won),
    conversations: count(d.conversations),
    pendingTasks: count(d.pendingTasks)
  };
}

export function normalizeAnalytics(raw) {
  const a = obj(raw);
  return {
    contacts: count(a.contacts),
    wonContacts: count(a.wonContacts),
    wonDeals: count(a.wonDeals),
    conversionPct: num(a.conversionPct),
    repeatCustomers: count(a.repeatCustomers),
    repeatPct: num(a.repeatPct),
    firstResponseMinutes: num(a.firstResponseMinutes),
    answeredConversations: count(a.answeredConversations),
    inboundConversations: count(a.inboundConversations),
    topOpportunityTopics: arr(a.topOpportunityTopics)
      .map(x => ({name: String(x.name ?? ''), total: count(x.total)}))
      .filter(x => x.name),
    averageWonCycleDays: num(a.averageWonCycleDays)
  };
}

export function normalizeCommercialAudit(raw) {
  const d = obj(raw), funnel = obj(d.funnel), activity = obj(d.activity),
    followups = obj(d.followups), totals = obj(d.totals);
  return {
    funnel: {
      total: count(funnel.total), won: count(funnel.won),
      open: count(funnel.open), won_value: count(funnel.won_value)
    },
    activity: {
      conversations: count(activity.conversations),
      contacted: count(activity.contacted)
    },
    followups: {
      queued: count(followups.queued), sent: count(followups.sent),
      failed: count(followups.failed)
    },
    contacts: arr(d.contacts).map(c => ({
      id: c.id ?? c.name, name: String(c.name ?? ''),
      conversations: count(c.conversations),
      opportunities: count(c.opportunities), won: count(c.won)
    })),
    campaigns: arr(d.campaigns).map(c => ({
      id: c.id ?? c.name, name: String(c.name ?? ''),
      sent: count(c.sent), wins: count(c.wins),
      conversion_pct: num(c.conversion_pct),
      attributed_value: count(c.attributed_value),
      estimated_roi_pct: num(c.estimated_roi_pct)
    })),
    totals: {
      attributed_wins: count(totals.attributed_wins),
      attributed_value: count(totals.attributed_value)
    }
  };
}

export function normalizeWhatsappActivity(raw) {
  const d = obj(raw), counts = obj(d.counts);
  return {
    items: arr(d.items),
    counts: {
      inbound: count(counts.inbound), outbound: count(counts.outbound),
      automation: count(counts.automation), manual: count(counts.manual),
      unknown: count(counts.unknown)
    }
  };
}

// One dashboard section: {data, error, loading}.
// - start: loading, previous data kept on screen.
// - success: normalized data replaces, error cleared.
// - failure: previous data kept (never blank), error surfaced for retry.
export const sectionInitial = {data: null, error: '', loading: true};
export function sectionReduce(state, action) {
  switch (action.type) {
    case 'start':
      return {...state, loading: true};
    case 'success':
      return {data: action.data, error: '', loading: false};
    case 'failure':
      return {...state, error: String(action.error || 'Error'), loading: false};
    default:
      return state;
  }
}

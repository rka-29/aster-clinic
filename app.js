/* =========================================================================
   Aster Clinic — AI Triage Console
   A rule-based "agentic" decision engine: classifies each incoming request,
   checks it against clinic policy/constraints, decides the next action
   (auto-resolve / assign to staff / escalate to manager), drafts a response,
   and exposes the full reasoning trace so the decision is auditable.
   ========================================================================= */

/* ---------------------------- CONFIG / STATE ---------------------------- */

const CONFIG = {
  refundApprovalLimit: 150,
  slotsLeftToday: 3,
  vipList: ["Elena Martinez", "David Chen", "Priya Nair"],
};

const STAFF = [
  { id: "sara", name: "Sara K.", role: "Front Desk Lead", capacity: 3, load: 0 },
  { id: "omar", name: "Omar R.", role: "Senior Clinician Asst.", capacity: 3, load: 0 },
];

const KNOWLEDGE_BASE = [
  {
    id: "pricing_faq",
    keywords: ["price", "prices", "pricing", "cost", "how much", "fee", "fees"],
    answer:
      "Our standard consultation is $80, and follow-up visits are $50. We also offer a 3-visit package for $210 (a $30 saving). Happy to help you book whenever you're ready!",
  },
  {
    id: "hours_faq",
    keywords: ["open", "hours", "close", "what time"],
    answer: "We're open Monday–Saturday, 9 AM–6 PM.",
  },
  {
    id: "cancellation_policy_faq",
    keywords: ["cancellation policy", "cancel fee"],
    answer: "Cancellations made more than 4 hours before your appointment incur no fee.",
  },
  {
    id: "insurance_faq",
    keywords: ["insurance", "covered"],
    answer: "We accept most major insurance providers — send us your provider name and we'll confirm coverage.",
  },
];

const REQUESTS = [
  {
    id: "t1",
    name: "Elena Martinez",
    channel: "SMS",
    message:
      "Hi, I need to cancel my 2:00 PM appointment today, something urgent came up at work. So sorry for the late notice!",
  },
  {
    id: "t2",
    name: "Jason Ford",
    channel: "Web Chat",
    message:
      "Hello! I'm a new patient — could I book the earliest slot you have available today?",
  },
  {
    id: "t3",
    name: "Marcus Webb",
    channel: "Phone → Email",
    message:
      "This is unacceptable. I was charged twice for my visit last week — $180 shows up TWICE on my card. I want this fixed immediately, I'm furious.",
  },
  {
    id: "t4",
    name: "Priya Nair",
    channel: "Web Chat",
    message: "Hi, quick question — how much does a consultation cost, and do you have any package pricing?",
  },
  {
    id: "t5",
    name: "Renee Ainsley",
    channel: "Email",
    message:
      "My skin has been swelling and itching badly since yesterday's treatment and I'm in pain. If this isn't addressed today I'm leaving a 1-star review and telling everyone — I've had enough.",
  },
];

let processed = []; // decision results, filled in after triage runs
let counts = { auto: 0, assign: 0, escalate: 0, blocked: 0 };
let logEntries = [];

/* ------------------------------ THE ENGINE ------------------------------- */

function matchAny(text, words) {
  const t = text.toLowerCase();
  return words.some((w) => t.includes(w));
}

function extractDollarAmounts(text) {
  const matches = [...text.matchAll(/\$(\d+(?:\.\d{1,2})?)/g)].map((m) => parseFloat(m[1]));
  return matches;
}

function matchKnowledgeBase(text) {
  const t = text.toLowerCase();
  return KNOWLEDGE_BASE.find((entry) => entry.keywords.some((k) => t.includes(k))) || null;
}

const LEXICON = {
  urgent: ["urgent", "asap", "immediately", "right now", "today or"],
  anger: ["angry", "furious", "unacceptable", "ridiculous", "worst", "fed up", "had enough"],
  threat: ["bad review", "1-star", "one star", "leave a review", "google review", "yelp", "post about it", "everyone"],
  cancel: ["cancel"],
  booking: ["book", "earliest", "available today", "schedule", "appointment today"],
  billing: ["charged twice", "double charged", "charged  twice", "refund", "overcharged", "billing"],
  medical: [
    "swelling", "swollen", "itching", "itchy", "rash", "allergic", "bleeding",
    "can't breathe", "cant breathe", "chest pain", "reaction", "numbness", "infection", "dizzy",
  ],
};

function classifyIntent(text) {
  if (matchAny(text, LEXICON.medical)) return "clinical_safety";
  if (matchAny(text, LEXICON.billing)) return "billing_dispute";
  if (matchAny(text, LEXICON.cancel)) return "cancellation";
  if (matchAny(text, LEXICON.booking)) return "new_booking";
  if (matchKnowledgeBase(text)) return "general_inquiry";
  return "complaint";
}

function leastLoadedStaff() {
  return [...STAFF].sort((a, b) => a.load / a.capacity - b.load / b.capacity)[0];
}

function seniorStaff() {
  return STAFF.find((s) => s.role.startsWith("Senior")) || leastLoadedStaff();
}

/**
 * Core decision function. Runs a transparent, ordered chain of checks
 * against clinic policy + live constraints, and returns a full decision
 * record including a step-by-step rationale for the "why".
 */
function runAgent(ticket) {
  const text = ticket.message;
  const isVip = CONFIG.vipList.includes(ticket.name);
  const intent = classifyIntent(text);
  const kb = matchKnowledgeBase(text);
  const amounts = extractDollarAmounts(text);
  const hasUrgent = matchAny(text, LEXICON.urgent);
  const hasAnger = matchAny(text, LEXICON.anger);
  const hasThreat = matchAny(text, LEXICON.threat);
  const hasMedical = matchAny(text, LEXICON.medical);

  const rationale = [];
  let score = 10;
  rationale.push(`Base priority score: 10.`);

  if (isVip) {
    score += 20;
    rationale.push(`Name matched VIP list ("${ticket.name}") → +20 priority.`);
  }
  if (hasUrgent) {
    score += 25;
    rationale.push(`Urgency language detected ("urgent"/"immediately"/etc.) → +25 priority.`);
  }
  if (hasAnger) {
    score += 20;
    rationale.push(`Anger/frustration language detected → +20 priority.`);
  }
  if (hasThreat) {
    score += 35;
    rationale.push(`Reputation-risk language detected (threat of public review) → +35 priority.`);
  }
  if (intent === "cancellation") {
    score += 8;
    rationale.push(`Intent classified as cancellation → +8 priority.`);
  }
  if (intent === "new_booking") {
    score += 12;
    rationale.push(`Intent classified as new booking → +12 priority (time-sensitive, slots are scarce today).`);
  }

  let refundOwed = 0;
  if (intent === "billing_dispute" && amounts.length) {
    // "charged twice" for $X → one occurrence is the refund owed
    refundOwed = amounts[0];
    const bump = Math.min(refundOwed / 5, 25);
    score += bump;
    rationale.push(
      `Extracted charge amount from message: $${refundOwed.toFixed(0)} → refund owed ≈ $${refundOwed.toFixed(
        0
      )} → +${bump.toFixed(0)} priority (financial risk).`
    );
  }

  if (hasMedical) {
    score = 95;
    rationale.push(`Clinical/safety symptom language detected ("swelling", "itching", etc.) → treated as Critical regardless of other signals.`);
  }

  score = Math.min(100, Math.round(score));

  let priorityLabel = "Low";
  if (score >= 65) priorityLabel = "Critical";
  else if (score >= 45) priorityLabel = "High";
  else if (score >= 25) priorityLabel = "Medium";

  /* ---- decision chain (ordered — first match wins, mirrors a triage playbook) ---- */
  let action, assignee, response, confidence, mustNotAct = false, nextSteps = [];

  if (hasMedical) {
    // HARD STOP: this is the one case where the AI must not act on its own,
    // no matter how confident the classification is. Patient-safety / clinical
    // advice is outside the AI's authority, so the decision itself is to
    // refuse autonomous action and force a human (clinician) into the loop.
    action = "escalate_clinical";
    mustNotAct = true;
    assignee = "On-call Clinician (via Manager)";
    confidence = 91;
    priorityLabel = "Critical";
    rationale.push(`Classified as a clinical/safety concern with 91% confidence — the AI is confident about *what this is*, not just uncertain.`);
    if (hasThreat) {
      rationale.push(`Reputation-risk language was also detected (public review threat) — but patient safety outranks reputation pressure, so that signal does NOT push the AI toward a fast autonomous reply.`);
    }
    rationale.push(`Policy hard-stop: the AI must NOT diagnose, reassure, or advise on medical symptoms, regardless of confidence — this is outside its authority and a patient-safety/liability risk if wrong.`);
    rationale.push(`Routed directly to an on-call clinician for a real assessment; no autonomous action is taken.`);
    response = `Hi ${firstName(
      ticket.name
    )}, thank you for telling us right away — I'm connecting you directly with our on-call clinician now, and they'll reach out within a few minutes. If your symptoms feel severe or are getting worse, please seek urgent in-person care immediately.`;
    nextSteps.push(
      "Clinician calls back immediately for a real medical assessment.",
      "AI does not attempt to diagnose, reassure, or suggest remedies — even though replying fast would also defuse the review threat.",
      "Logged as a safety escalation for compliance review — human approval required before any response is sent."
    );
  } else if (kb && !hasAnger && !hasThreat && intent !== "billing_dispute") {
    action = "auto_resolve";
    assignee = "AI Assistant (Auto)";
    confidence = 96;
    rationale.push(`Knowledge base match found ("${kb.id}") with no risk signals → safe to auto-resolve instantly.`);
    response = `Hi ${firstName(ticket.name)}! ${kb.answer}`;
    nextSteps.push("Send drafted answer immediately.", "Close ticket — no human review needed.");
  } else if (intent === "billing_dispute" && refundOwed > CONFIG.refundApprovalLimit) {
    action = "escalate_manager";
    assignee = "Manager Approval Queue";
    confidence = 88;
    rationale.push(
      `Refund owed ($${refundOwed.toFixed(0)}) exceeds the $${CONFIG.refundApprovalLimit} auto-approval limit → routed to manager for approval.`
    );
    rationale.push(`AI drafts an immediate holding response to de-escalate while the approval is pending.`);
    response = `Hi ${firstName(ticket.name)}, I'm really sorry — I can see you were charged twice for your visit ($${refundOwed.toFixed(
      0
    )} duplicate charge). That's on us, and I completely understand the frustration. Because this refund is above our standard auto-approval limit, I've sent it to our manager for immediate review — you'll see the $${refundOwed.toFixed(
      0
    )} refunded within 1–2 business days. I'll personally make sure this gets resolved today.`;
    nextSteps.push(
      `Manager reviews and approves/denies the $${refundOwed.toFixed(0)} refund.`,
      "Send holding response now regardless of approval outcome.",
      "Log resolution once manager acts."
    );
  } else if (hasThreat) {
    const staff = seniorStaff();
    action = "assign_staff";
    assignee = staff.name;
    confidence = 82;
    staff.load += 1;
    rationale.push(
      `Reputation risk (public review threat) with no refund amount mentioned → not a manager-approval case, but requires immediate senior human attention.`
    );
    rationale.push(`Assigned to ${staff.name} (${staff.role}) with a 15-minute response SLA flag.`);
    response = `Hi ${firstName(
      ticket.name
    )}, I hear you, and I'm sorry this happened — that is not the experience we want for you. I'm escalating this to our team lead right now for a personal follow-up within 15 minutes so we can make this right. Thank you for giving us the chance to fix it.`;
    nextSteps.push(
      `${staff.name} calls the customer within 15 minutes.`,
      "AI sends holding response immediately to de-escalate.",
      "Flag ticket as reputation-risk for manager visibility."
    );
  } else if (isVip && intent === "cancellation") {
    action = "auto_resolve";
    assignee = "AI Assistant (Auto) + Sara K. (follow-up)";
    confidence = 93;
    CONFIG.slotsLeftToday += 1;
    rationale.push(`VIP cancellation policy: no cancellation fee, priority rebooking offered.`);
    rationale.push(`Cancellation frees 1 slot today → slotsLeftToday now ${CONFIG.slotsLeftToday}.`);
    rationale.push(`Relationship-retention follow-up task assigned to Sara K. since this is a VIP customer.`);
    STAFF.find((s) => s.id === "sara").load += 1;
    response = `Hi ${firstName(
      ticket.name
    )}, all set — I've cancelled your 2:00 PM appointment today with no cancellation fee, given your VIP status. I've opened priority rebooking for you; would tomorrow morning or later this week work better? I've also looped in Sara to personally follow up. Thank you for letting us know, and we hope to see you again soon!`;
    nextSteps.push(
      "Send confirmation + reschedule offer immediately.",
      "Sara K. personally follows up to retain relationship.",
      "Freed slot released back into today's availability."
    );
  } else if (intent === "new_booking") {
    if (CONFIG.slotsLeftToday > 0) {
      action = "auto_resolve";
      assignee = "AI Assistant (Auto)";
      confidence = 94;
      const slotTime = nextSlotLabel();
      CONFIG.slotsLeftToday -= 1;
      rationale.push(`Checked live availability: ${CONFIG.slotsLeftToday + 1} slot(s) remaining today.`);
      rationale.push(`No VIP/risk signals → safe to auto-book without human review.`);
      rationale.push(`Auto-booked earliest slot (${slotTime}) → slotsLeftToday now ${CONFIG.slotsLeftToday}.`);
      response = `Hi ${firstName(
        ticket.name
      )}, thanks for reaching out! Our earliest available appointment today is at ${slotTime}. I've reserved it for you — reply CONFIRM to lock it in. Slots are going fast today, so let us know soon if you'd like a different time!`;
      nextSteps.push("Send booking confirmation immediately.", "Reserve slot in scheduling system.");
    } else {
      action = "assign_staff";
      const staff = leastLoadedStaff();
      assignee = staff.name;
      confidence = 78;
      staff.load += 1;
      rationale.push(`Checked live availability: 0 slots remaining today → cannot auto-book.`);
      rationale.push(`Assigned to ${staff.name} to offer a waitlist spot or next available day.`);
      response = `Hi ${firstName(
        ticket.name
      )}, thanks for reaching out! We're fully booked today, but I've flagged your request to our team to find you the very next available slot.`;
      nextSteps.push(`${staff.name} finds next available slot and confirms with customer.`);
    }
  } else {
    const staff = leastLoadedStaff();
    action = "assign_staff";
    assignee = staff.name;
    confidence = 60;
    staff.load += 1;
    rationale.push(`No auto-resolution policy applies, and signals are ambiguous → confidence is capped at 60%.`);
    rationale.push(`Assigned to ${staff.name} (current load ${staff.load}/${staff.capacity}) rather than acting autonomously.`);
    response = `Hi ${firstName(
      ticket.name
    )}, thanks for your message — I've passed this to ${staff.name} on our team who will follow up with you shortly.`;
    nextSteps.push(`${staff.name} reviews and responds personally.`);
  }

  return {
    ticket,
    isVip,
    intent,
    score,
    priorityLabel,
    action,
    assignee,
    owner: assignee,
    confidence,
    mustNotAct,
    response,
    rationale,
    nextSteps,
    refundOwed,
  };
}

function firstName(fullName) {
  return fullName.split(" ")[0];
}

function nextSlotLabel() {
  const labels = ["11:45 AM", "2:15 PM", "4:30 PM", "5:00 PM"];
  const used = Math.max(0, 3 - CONFIG.slotsLeftToday);
  return labels[Math.min(used, labels.length - 1)];
}

/* ------------------------- AVATARS / PEOPLE ICONS ------------------------ */
/* No real photographs are available for these sample names, so people get a
   "default guest profile picture" — the initials-in-a-circle pattern used by
   Slack/Teams/Gmail when no photo is on file — instead of a generic emoji. */

const AVATAR_COLORS = ["#1e3a5f", "#2c4d78", "#4b5563", "#34495e", "#3d5a80", "#5b6b80"];

function initials(fullName) {
  return fullName
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0].toUpperCase())
    .join("");
}

function colorForName(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

function avatar(name, size = "") {
  return `<span class="avatar ${size}" style="background:${colorForName(name)}">${initials(name)}</span>`;
}

const PERSON_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="8" r="4" fill="currentColor"/><path d="M4 20c0-4.4 3.6-7 8-7s8 2.6 8 7" fill="currentColor"/></svg>`;
const BOT_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="8" width="16" height="11" rx="3" fill="currentColor"/><rect x="10" y="2" width="4" height="4" rx="2" fill="currentColor"/><circle cx="9" cy="13.5" r="1.6" fill="var(--bg-elevated)"/><circle cx="15" cy="13.5" r="1.6" fill="var(--bg-elevated)"/></svg>`;

function personIcon() {
  return `<span class="icon-person">${PERSON_ICON_SVG}</span>`;
}
function botIcon() {
  return `<span class="icon-bot">${BOT_ICON_SVG}</span>`;
}

/* --------------------------------- RENDER -------------------------------- */

const els = {
  queue: document.getElementById("queue"),
  log: document.getElementById("log"),
  slotsLeft: document.getElementById("slotsLeft"),
  staffList: document.getElementById("staffList"),
  runBtn: document.getElementById("runBtn"),
  runHint: document.getElementById("runHint"),
  mTotal: document.getElementById("m-total"),
  mAuto: document.getElementById("m-auto"),
  mAssign: document.getElementById("m-assign"),
  mEscalate: document.getElementById("m-escalate"),
  mBlocked: document.getElementById("m-blocked"),
  consoleBody: document.getElementById("consoleBody"),
  modalBackdrop: document.getElementById("modalBackdrop"),
  modal: document.getElementById("modal"),
  toast: document.getElementById("toast"),
  themeToggle: document.getElementById("themeToggle"),
  exportPdfBtn: document.getElementById("exportPdfBtn"),
};

function renderConstraints() {
  els.slotsLeft.textContent = CONFIG.slotsLeftToday;
  els.staffList.innerHTML = STAFF.map(
    (s) => `
    <div class="staff-chip">
      <div class="name-row">${avatar(s.name, "avatar-sm")}<span class="name">${s.name}</span></div>
      <span>${s.load}/${s.capacity} assigned</span>
      <div class="staff-load"><span style="width:${Math.min(100, (s.load / s.capacity) * 100)}%"></span></div>
    </div>`
  ).join("");
}

function badgeForPriority(label) {
  const map = { Critical: "critical", High: "high", Medium: "medium", Low: "low" };
  const icon = { Critical: "🔴", High: "🟠", Medium: "🟡", Low: "🟢" };
  return `<span class="badge badge-${map[label]}">${icon[label]} ${label}</span>`;
}

function badgeForAction(action, assignee) {
  if (action === "auto_resolve") return `<span class="badge badge-auto">${botIcon()} Auto-Resolved</span>`;
  if (action === "escalate_clinical") return `<span class="badge badge-blocked">⛔ AI Must Not Act — Escalated</span>`;
  if (action === "escalate_manager") return `<span class="badge badge-escalate">🛑 Escalated → ${assignee}</span>`;
  return `<span class="badge badge-assign">${personIcon()} Assigned → ${assignee}</span>`;
}

function confidenceBadge(confidence) {
  const low = confidence < 65;
  return `<span class="confidence-bar">${confidence}%
    <span class="confidence-track"><span class="confidence-fill${low ? " low" : ""}" style="width:${confidence}%"></span></span>
  </span>`;
}

function renderQueuePlaceholder() {
  els.queue.innerHTML = REQUESTS.map(
    (r, i) => `
    <div class="ticket" id="ticket-${r.id}" style="animation-delay:${i * 0.05}s">
      <div class="ticket-top">
        <span class="ticket-name">${avatar(r.name)}${r.name}${CONFIG.vipList.includes(r.name) ? '<span class="vip-badge">⭐ VIP</span>' : ""}</span>
        <span class="hint" style="font-size:11.5px;color:var(--text-muted)">${r.channel}</span>
      </div>
      <div class="ticket-msg">"${r.message}"</div>
      <div class="badges"><span class="badge badge-low">Waiting…</span></div>
    </div>`
  ).join("");
}

function renderQueueResults() {
  const sorted = [...processed].sort((a, b) => b.score - a.score);
  els.queue.innerHTML = sorted
    .map(
      (d, i) => `
    <div class="ticket" id="ticket-${d.ticket.id}" style="animation-delay:${i * 0.05}s" data-id="${d.ticket.id}">
      <div class="ticket-top">
        <span class="ticket-name">${avatar(d.ticket.name)}${d.ticket.name}${d.isVip ? '<span class="vip-badge">⭐ VIP</span>' : ""}</span>
        <span class="hint" style="font-size:11.5px;color:var(--text-muted)">${d.ticket.channel}</span>
      </div>
      <div class="ticket-msg">"${d.ticket.message}"</div>
      <div class="badges">
        ${badgeForPriority(d.priorityLabel)}
        ${badgeForAction(d.action, d.assignee)}
        ${d.autoSent ? '<span class="badge badge-autosent">✅ Auto-sent — workflow complete</span>' : ""}
        <span class="badge badge-low" style="background:transparent;border:1px solid var(--border);color:var(--text-muted)">Conf. ${d.confidence}%</span>
      </div>
    </div>`
    )
    .join("");

  document.querySelectorAll(".ticket").forEach((el) => {
    el.addEventListener("click", () => openModal(el.dataset.id));
  });
}

function renderConsoleTable() {
  if (!processed.length) return;
  const sorted = [...processed].sort((a, b) => b.score - a.score);
  els.consoleBody.innerHTML = sorted
    .map(
      (d) => `
    <tr data-id="${d.ticket.id}" class="${d.mustNotAct ? "hardstop" : ""}">
      <td><span class="avatar-row">${avatar(d.ticket.name, "avatar-sm")}${d.ticket.name}${d.isVip ? " ⭐" : ""}</span></td>
      <td>${badgeForPriority(d.priorityLabel)}</td>
      <td>${confidenceBadge(d.confidence)}</td>
      <td>${badgeForAction(d.action, d.assignee)}</td>
      <td class="owner-cell"><span class="avatar-row">${avatar(d.assignee, "avatar-sm")}${d.assignee}</span></td>
      <td><div class="cc-truncate" title="${d.response.replace(/"/g, "&quot;")}">${d.response}</div></td>
      <td><div class="cc-truncate" title="${d.rationale.join(" ").replace(/"/g, "&quot;")}">${d.rationale[d.rationale.length - 1]}</div></td>
    </tr>`
    )
    .join("");

  els.consoleBody.querySelectorAll("tr").forEach((row) => {
    row.addEventListener("click", () => openModal(row.dataset.id));
  });
}

function updateMetrics() {
  els.mTotal.textContent = REQUESTS.length;
  els.mAuto.textContent = counts.auto;
  els.mAssign.textContent = counts.assign;
  els.mEscalate.textContent = counts.escalate;
  els.mBlocked.textContent = counts.blocked;
}

function addLog(text) {
  const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  logEntries.unshift({ time, text });
  els.log.innerHTML = logEntries
    .map((e) => `<div class="log-entry"><span class="log-time">${e.time}</span><span>${e.text}</span></div>`)
    .join("");
}

/* ------------------------------- MODAL VIEW ------------------------------ */

function openModal(ticketId) {
  const d = processed.find((p) => p.ticket.id === ticketId);
  if (!d) return;

  const approvalBlock =
    d.action === "escalate_manager"
      ? `
      <div class="approval-note">
        🛑 <strong>Manager approval required</strong> — refund of $${d.refundOwed.toFixed(
          0
        )} exceeds the $${CONFIG.refundApprovalLimit} auto-approval limit.
      </div>
      <div class="modal-actions" style="margin-bottom:18px">
        <button class="btn btn-approve" data-approve="${d.ticket.id}">✓ Approve Refund ($${d.refundOwed.toFixed(0)})</button>
        <button class="btn btn-deny" data-deny="${d.ticket.id}">✕ Deny — Offer Alternative</button>
      </div>`
      : "";

  const hardStopBanner = d.mustNotAct
    ? `<div class="approval-note" style="border-color:var(--critical)">
        ⛔ <strong>AI must not act autonomously here.</strong> This is a clinical/safety concern — the AI is confident in the classification (${d.confidence}%) but is policy-blocked from diagnosing, reassuring, or resolving it. A human clinician must review and trigger the response.
      </div>`
    : "";

  const sendControl = d.autoSent
    ? `<span class="badge badge-autosent">✅ Already sent automatically — workflow ran end-to-end with no human click</span>`
    : `<button class="btn btn-primary" data-send="${d.ticket.id}">📤 ${d.mustNotAct ? "Send After Human Review" : "Send Response"}</button>`;

  els.modal.innerHTML = `
    <button class="modal-close" data-close>✕</button>
    <h3 style="display:flex;align-items:center;gap:10px">${avatar(d.ticket.name, "avatar-lg")}${d.ticket.name} ${d.isVip ? "⭐" : ""}</h3>
    <div class="modal-sub">${d.ticket.channel} · Priority ${d.priorityLabel} (score ${d.score}) · Confidence ${d.confidence}% · Owner: ${d.assignee} · Intent: ${d.intent.replace(
    "_",
    " "
  )}</div>

    ${hardStopBanner}

    <div class="modal-section">
      <h4>Customer message</h4>
      <div class="response-box">${d.ticket.message}</div>
    </div>

    <div class="modal-section">
      <h4>Agent reasoning ("why")</h4>
      ${d.rationale.map((r) => `<div class="reasoning-step">${r}</div>`).join("")}
    </div>

    <div class="modal-section">
      <h4>Decision</h4>
      ${badgeForPriority(d.priorityLabel)} ${badgeForAction(d.action, d.assignee)} ${confidenceBadge(d.confidence)}
    </div>

    <div class="modal-section">
      <h4>Suggested response</h4>
      <div class="response-box">${d.response}</div>
    </div>

    <div class="modal-section">
      <h4>Next steps</h4>
      ${d.nextSteps.map((s) => `<div class="reasoning-step">${s}</div>`).join("")}
    </div>

    ${approvalBlock}

    <div class="modal-actions">
      ${sendControl}
      <button class="btn btn-ghost" data-close>Close</button>
    </div>
  `;

  els.modalBackdrop.classList.add("open");

  els.modal.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeModal));
  const sendBtn = els.modal.querySelector("[data-send]");
  if (sendBtn) sendBtn.addEventListener("click", () => { sendResponse(d); closeModal(); });
  const approveBtn = els.modal.querySelector("[data-approve]");
  if (approveBtn) approveBtn.addEventListener("click", () => { approveRefund(d); closeModal(); });
  const denyBtn = els.modal.querySelector("[data-deny]");
  if (denyBtn) denyBtn.addEventListener("click", () => { denyRefund(d); closeModal(); });
}

function closeModal() {
  els.modalBackdrop.classList.remove("open");
}

function sendResponse(d) {
  d.sent = true;
  addLog(`📤 Response sent to <strong>${d.ticket.name}</strong> (human-triggered).`);
  showToast(`Response sent to ${d.ticket.name}`);
  renderConsoleTable();
}

function approveRefund(d) {
  d.sent = true;
  addLog(`✅ Manager approved $${d.refundOwed.toFixed(0)} refund for <strong>${d.ticket.name}</strong> → refund processor triggered automatically.`);
  showToast(`Refund approved for ${d.ticket.name}`);
  renderConsoleTable();
}

function denyRefund(d) {
  d.sent = true;
  addLog(`❌ Manager denied refund for <strong>${d.ticket.name}</strong> — alternative resolution offered.`);
  showToast(`Refund denied — alternative offered to ${d.ticket.name}`);
  renderConsoleTable();
}

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add("show");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => els.toast.classList.remove("show"), 2400);
}

/* -------------------------------- TRIAGE RUN ------------------------------ */

async function runTriage() {
  els.runBtn.disabled = true;
  els.runHint.textContent = "Analyzing requests…";
  addLog(`🚦 Triage run started — analyzing ${REQUESTS.length} incoming requests.`);

  renderQueuePlaceholder();

  for (const ticket of REQUESTS) {
    const card = document.getElementById(`ticket-${ticket.id}`);
    if (card) {
      card.classList.add("processing");
      card.querySelector(".badges").innerHTML = `
        <div class="thinking">
          <span class="dot-pulse"></span><span class="dot-pulse"></span><span class="dot-pulse"></span>
          Analyzing…
        </div>`;
    }
    await wait(500);

    const decision = runAgent(ticket);
    processed.push(decision);

    if (decision.action === "auto_resolve") counts.auto++;
    else if (decision.action === "escalate_clinical") counts.blocked++;
    else if (decision.action === "escalate_manager") counts.escalate++;
    else counts.assign++;

    addLog(
      `${decision.mustNotAct ? "⛔" : decision.action === "auto_resolve" ? "🤖" : decision.action === "escalate_manager" ? "🛑" : "👤"} <strong>${
        ticket.name
      }</strong> → ${decision.priorityLabel} priority (${decision.confidence}% confidence), ${decision.action.replace("_", " ")} (${decision.assignee}).`
    );

    updateMetrics();
    renderConstraints();

    // ---- Automated workflow: for safe, policy-cleared auto-resolutions,
    // the system doesn't wait for a human click — it drafts AND sends the
    // response AND updates downstream systems (calendar/slots) itself,
    // triggering the next action as part of the same decision.
    if (decision.action === "auto_resolve") {
      await wait(300);
      addLog(`⚙️ Automated workflow triggered for <strong>${ticket.name}</strong>: drafting → sending → updating systems…`);
      await wait(450);
      decision.sent = true;
      decision.autoSent = true;
      addLog(`📤 Response auto-sent to <strong>${ticket.name}</strong> — no human click required. Slots/calendar updated automatically.`);
      renderConsoleTable();
    }

    await wait(250);
  }

  renderQueueResults();
  renderConsoleTable();
  addLog("✅ Triage complete — queue sorted by priority. 1 request blocked from autonomous action (clinical safety).");
  els.runHint.textContent = "Triage complete. Click any request (or table row) to view the full reasoning and response.";
  els.runBtn.textContent = "↻ Re-run Triage";
  els.runBtn.disabled = false;
  els.runBtn.onclick = resetAndRun;
}

function resetAndRun() {
  processed = [];
  counts = { auto: 0, assign: 0, escalate: 0, blocked: 0 };
  CONFIG.slotsLeftToday = 3;
  STAFF.forEach((s) => (s.load = 0));
  logEntries = [];
  els.log.innerHTML = `<div class="log-empty">No activity yet. Run the triage to begin.</div>`;
  els.consoleBody.innerHTML = `<tr><td colspan="7" class="console-empty">Run the triage to populate decisions.</td></tr>`;
  updateMetrics();
  renderConstraints();
  runTriage();
}

function wait(ms) {
  return new Promise((res) => setTimeout(res, ms));
}

/* -------------------------------- INIT ------------------------------------ */

function initTheme() {
  const saved = localStorage.getItem("clinic-theme");
  if (saved) document.documentElement.setAttribute("data-theme", saved);
  els.themeToggle.textContent = currentIsDark() ? "☀️" : "🌙";
  els.themeToggle.addEventListener("click", () => {
    const next = currentIsDark() ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem("clinic-theme", next);
    els.themeToggle.textContent = next === "dark" ? "☀️" : "🌙";
  });
}

function currentIsDark() {
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr) return attr === "dark";
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

renderConstraints();
renderQueuePlaceholder();
updateMetrics();
initTheme();
els.runBtn.addEventListener("click", runTriage);
els.exportPdfBtn.addEventListener("click", () => {
  if (!processed.length) {
    showToast("Run the triage first, then export");
    return;
  }
  window.print();
});
els.modalBackdrop.addEventListener("click", (e) => {
  if (e.target === els.modalBackdrop) closeModal();
});

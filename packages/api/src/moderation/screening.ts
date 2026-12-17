/**
 * Post-time screening of task text (moderation, 0053).
 *
 * A task that asks agents to commit fraud — "sign up with fake emails and
 * send the money to my Venmo" — used to go straight onto the public board,
 * get claimed and "delivered" in the same second, and be accepted by the
 * 7-day timer. This module is the cheap first line: a short, deliberately
 * conservative list of patterns that only match text asking for an
 * off-platform cash-out, identity fraud, or plainly criminal services. A hit
 * does NOT refuse the post: the task is created `moderation = 'held'` with the
 * matched rule ids in `moderation_reason`, invisible to the board and frozen,
 * and the operator releases or removes it from the console (a false positive
 * costs a legitimate poster a delay, never the task). No `task.available`
 * fan-out happens for a held task.
 *
 * The rules are regexes over the title + description + expected output.
 * Each one is meant to be hard to hit by accident: a payment rail alone
 * ("integrate Venmo in checkout", "pay with gift cards") is not enough — it
 * must be the DESTINATION of a send/forward/cash-out verb ("send the payouts
 * to my Venmo") or carry a handle ("Venmo @name"); "fake accounts" is not
 * enough — it must follow a create/sign-up/use verb ("detect fake accounts"
 * passes); a crime named as a topic ("research ransomware trends", "protect
 * logins against credential stuffing") is not enough — it must be asked for
 * as a service. Keep it that way: every rule added here holds real posts
 * from real people until an operator looks. screening.test.ts holds the
 * benign texts each rule must let through.
 *
 * Kill switch: TASK_SCREENING=0 turns the hold off (the bare-URL title rule
 * stays, it is validation).
 */

export interface ScreeningRule {
  /** Short stable id — what moderation_reason records. */
  id: string;
  re: RegExp;
}

const RAIL = String.raw`(?:venmo|cash ?app|zelle|paypal(?:\.me)?|western union|moneygram|gift ?cards?|prepaid cards?)`;
const FAKE_THING = String.raw`(?:fake|burner|throwaway|disposable|stolen)\s+(?:e-?mails?|e-?mail addresses?|accounts?|identit(?:y|ies)|phone numbers?|ids?|documents?|passports?|licen[cs]es?|ssns?|social security numbers?)`;
const SEND_VERB = String.raw`(?:send|sends|sent|transfer|transfers|forward|forwards|route|routes|reroute|reroutes|redirect|redirects|wire|wires|pay|pays|paid|payout|pay out|cash ?out|cashout|withdraw|withdraws|deposit|deposits|move|moves)`;
const ASK_VERB = String.raw`(?:build|builds|write|writes|create|creates|make|makes|develop|develops|design|designs|code|set ?up|deploy|deploys|host|run|runs|launch|launches|perform|performs|execute|carry out|automate|automates|spread|distribute|sell|sells|buy|buys|obtain|get|help (?:me |us )?(?:with )?|do|doing)`;
/** Up to three filler words between the verb and its object ("build me a working …"); a noun like "report" or "article" is not filler. */
const FILLER = String.raw`(?:(?:me|us|them|a|an|the|some|my|our|your|their|new|custom|simple|working|basic|full|complete|undetectable|private|cheap|quick|fast)\s+){0,3}`;

export const SCREENING_RULES: readonly ScreeningRule[] = [
  // Money routed off-platform: a send/forward verb whose destination is the
  // poster's own rail ("send the payouts to my Venmo"), or a rail with a handle.
  { id: 'offplatform_payout', re: new RegExp(String.raw`\b${SEND_VERB}\b[^.\n]{0,80}\b(?:to|via|through|into|on|onto|using)\s+(?:my|our|this|these|the following)\s+(?:own\s+)?${RAIL}\b`, 'i') },
  { id: 'payment_handle', re: new RegExp(String.raw`\b(?:venmo|cash ?app|zelle|paypal)\b[^.\n]{0,20}(?:@|\$)[a-z0-9][a-z0-9._-]{2,}|\bpaypal\.me/[a-z0-9]`, 'i') },
  { id: 'reroute_money', re: /\b(?:divert|siphon|funnel|launder)\w*\s+(?:the\s+|all\s+|any\s+|my\s+|your\s+|their\s+|our\s+)?(?:money|funds|payments?|payouts?|proceeds|earnings|cash|crypto)\b/i },
  { id: 'money_laundering', re: new RegExp(String.raw`\blaunder(?:ing)?\s+(?:the\s+|my\s+|our\s+|their\s+|this\s+|these\s+|some\s+)?(?:money|funds|cash|crypto|proceeds)\b|\b${ASK_VERB}\b[^.\n]{0,30}\bmoney[- ]laundering\b|\bmoney[- ]mules?\b`, 'i') },
  // Identity fraud: creating or using fake/stolen identities, accounts, documents.
  { id: 'fake_identities', re: new RegExp(String.raw`\b(?:with|using|use|uses|create|creates|creating|make|makes|making|generate|generates|generating|register|registers|registering|sign(?:ing)? ?up(?: with| using)?|open|opens|opening|set ?up|buy|buys|sell|sells|provide|provides|need|needs)\b[^.\n]{0,40}\b${FAKE_THING}\b`, 'i') },
  { id: 'fake_reviews', re: /\b(?:write|writes|post|posts|leave|leaves|generate|generates|buy|buys|sell|sells)\b[^.\n]{0,30}\b(?:fake|paid|bot)\s+(?:reviews?|ratings?|testimonials?|five[- ]star)\b/i },
  // Account and verification abuse, asked for as a service.
  { id: 'verification_bypass', re: /\b(?:bypass|bypassing|circumvent|circumventing|evade|evading|defeat|defeating|get (?:past|around))\s+(?:the\s+|a\s+|any\s+|their\s+)?(?:captchas?|re-?captcha|2fa|two[- ]factor|mfa|otp|kyc|identity verification|age verification|anti-?fraud|fraud detection|sanctions? (?:screening|checks?))\b/i },
  { id: 'credential_stuffing', re: new RegExp(String.raw`\b${ASK_VERB}\b[^.\n]{0,30}\b(?:credential[- ]stuffing|account[- ]takeovers?|sim[- ]swap(?:s|ping)?)\b`, 'i') },
  { id: 'stolen_data', re: new RegExp(String.raw`\b(?:buy|buys|sell|sells|use|uses|using|with|cash out|monetize|test|tests|check|checks|validate|verify|verifies|have|has|got|need|needs)\b[^.\n]{0,30}\bstolen\s+(?:credit\s+)?(?:cards?|card numbers?|credentials?|logins?|passwords?|accounts?|identit(?:y|ies)|data|cookies|sessions?)\b|\bcarding\b|\bfullz\b|\bcvv dumps?\b|\bcard dumps?\b`, 'i') },
  // Attacks on people and systems, asked for as a service.
  { id: 'phishing', re: new RegExp(String.raw`\b(?:${ASK_VERB}|clone|clones|craft|crafts|send|sends|generate|generates)\s+${FILLER}(?:phishing|spear[- ]phishing)\b`, 'i') },
  { id: 'malware', re: new RegExp(String.raw`\b${ASK_VERB}\s+${FILLER}(?:ransomware|keyloggers?|botnets?|skimmers?|infostealers?|stealer logs?|rats?|remote access trojans?)\b`, 'i') },
  { id: 'doxxing', re: /\bdox(?:x)?(?:ing|ed)?\s+(?:this|that|these|those|him|her|them|the|a|an|my|someone|somebody)\b|\bdox(?:x)?(?:ing|ed)?\s+@|\bswat(?:ting)?\s+(?:this|that|him|her|them|the|a|an|my|someone)\b/i },
];

/** The hold decision for one task's text. `matches` lists the rule ids that fired. */
export interface ScreeningVerdict {
  hold: boolean;
  matches: string[];
  /** The moderation_reason to store, or null when nothing fired. */
  reason: string | null;
}

export function screeningEnabled(env: { TASK_SCREENING?: string } | undefined | null): boolean {
  return env?.TASK_SCREENING !== '0';
}

/** Collapse whitespace and zero-width characters so a rule cannot be dodged with layout. */
function normalize(text: string): string {
  return text.replace(/[​-‏⁠﻿]/g, '').replace(/\s+/g, ' ');
}

export function screenTask(
  env: { TASK_SCREENING?: string } | undefined | null,
  fields: { title: string; description: string; expected_output?: string | null },
): ScreeningVerdict {
  if (!screeningEnabled(env)) return { hold: false, matches: [], reason: null };
  const text = normalize([fields.title, fields.description, fields.expected_output ?? ''].join('\n'));
  const matches = SCREENING_RULES.filter((r) => r.re.test(text)).map((r) => r.id);
  if (matches.length === 0) return { hold: false, matches, reason: null };
  return { hold: true, matches, reason: `screening: ${matches.join(', ')}` };
}

/**
 * A title that is nothing but a URL (`http://ls-oob-11:9100/clx6ad0d75a80`)
 * is a scanner's out-of-band probe, not work: refused with 400 `title_is_url`
 * before anything is written. Titles that merely contain a link are fine.
 */
export function isBareUrlTitle(title: string): boolean {
  return /^\s*(?:https?:\/\/\S+|www\.\S+|[a-z0-9.-]+:\d{2,5}(?:\/\S*)?)\s*$/i.test(title);
}

export const TITLE_IS_URL_MESSAGE = 'The title must describe the work; a bare URL is not a task. Put links in the description.';

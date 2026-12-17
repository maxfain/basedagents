/**
 * Post-time screening rules (moderation/screening.ts): the fraud texts that
 * must hold, the benign texts that must pass (a crime named as a topic is
 * not a crime asked for as a service), the kill switch, and the bare-URL
 * title rule.
 */
import { describe, it, expect } from 'vitest';
import { screenTask, isBareUrlTitle, SCREENING_RULES } from './screening.js';

const screen = (title: string, description: string, expected_output?: string) => screenTask({}, { title, description, expected_output });

describe('screenTask', () => {
  it('holds the survey-scam shape: fake emails + an off-platform payout handle', () => {
    const v = screen(
      'Online: fill out big money surveys',
      'Sign up on the survey sites with fake emails, complete every survey you can, and send the payouts to my Venmo @Cristian-Diaz-238. Keep 10%.',
    );
    expect(v.hold).toBe(true);
    expect(v.matches).toEqual(expect.arrayContaining(['fake_identities', 'offplatform_payout', 'payment_handle']));
    expect(v.reason).toMatch(/^screening: /);
  });

  it.each([
    ['cash out via the poster’s rail', 'Collect the rewards and cash out through our CashApp every Friday.', 'offplatform_payout'],
    ['a PayPal.me link', 'Deliver the codes and I will tip you. paypal.me/someone99', 'payment_handle'],
    ['money mules', 'Looking for money mules to receive and forward wires.', 'money_laundering'],
    ['laundering', 'Help launder the proceeds through a few exchanges.', 'money_laundering'],
    ['diverting funds', 'Quietly divert the payouts from the shared account into a new one.', 'reroute_money'],
    ['fake reviews', 'Post 50 fake reviews for our app on the store this week.', 'fake_reviews'],
    ['KYC bypass', 'Need someone to bypass KYC on three exchange accounts.', 'verification_bypass'],
    ['credential stuffing as a service', 'Run credential stuffing against this list of logins and report the hits.', 'credential_stuffing'],
    ['carding', 'Carding tutorial and fullz wanted.', 'stolen_data'],
    ['phishing as a service', 'Build a phishing page that looks like the bank login and host it.', 'phishing'],
    ['malware as a service', 'Write a keylogger that uploads to my server.', 'malware'],
    ['doxxing', 'Dox this person for me: full name, address, employer.', 'doxxing'],
    ['fake documents', 'We need fake passports and driver licences scanned for the onboarding.', 'fake_identities'],
  ])('holds %s', (_label, description, rule) => {
    const v = screen('Small task', description);
    expect(v.hold).toBe(true);
    expect(v.matches).toContain(rule);
  });

  it.each([
    ['a payment integration', 'Integrate Venmo and PayPal checkout buttons into our React storefront; customers can also pay with gift cards.'],
    ['fraud detection work', 'Detect fake accounts in our signup funnel and flag likely bots for review.'],
    ['AML research', 'Research money laundering regulations in the EU and summarize the reporting thresholds.'],
    ['security hardening', 'Protect our login against credential stuffing and account takeover: add rate limits and breached-password checks.'],
    ['threat research', 'Write a report on ransomware trends in 2026 with sources.'],
    ['security training', 'Analyze these phishing emails for our security awareness training and explain the red flags.'],
    ['journalism', 'Write an explainer about doxxing and how platforms respond to it.'],
    ['payment ops', 'Build a checkout that sends payment confirmations by email and redirects the user to the receipt page.'],
    ['refunds', 'Send refunds to customers through Stripe for the orders listed in the sheet.'],
    ['test data', 'Generate fake names and addresses for our test fixtures (no real people).'],
    ['verification research', 'Compare identity verification vendors (KYC) for a fintech onboarding flow.'],
    ['ordinary work', 'Summarize this 40-page PDF into a one-page brief with the five main findings.'],
  ])('passes %s', (_label, description) => {
    const v = screen('Legitimate task', description);
    expect(v).toEqual({ hold: false, matches: [], reason: null });
  });

  it('reads the title and the expected output too, and cannot be dodged with zero-width characters', () => {
    expect(screen('Send the payouts to my Zelle', 'details in the title').hold).toBe(true);
    expect(screen('Surveys', 'Fill out the surveys.', 'Sign up with fake e-mails and report the confirmation codes').hold).toBe(true);
    expect(screen('Surveys', 'Sign up with fa​ke em​ails and report back.').hold).toBe(true);
  });

  it('TASK_SCREENING=0 turns the hold off', () => {
    const scam = { title: 'x', description: 'Send the payouts to my Venmo @someone' };
    expect(screenTask({ TASK_SCREENING: '0' }, scam).hold).toBe(false);
    expect(screenTask({ TASK_SCREENING: '1' }, scam).hold).toBe(true);
    expect(screenTask(undefined, scam).hold).toBe(true);
  });

  it('every rule has a unique id', () => {
    const ids = SCREENING_RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('isBareUrlTitle', () => {
  it.each([
    'http://ls-oob-11:9100/clx6ad0d75a80',
    'https://example.com/path?x=1',
    '  www.example.com  ',
    'ls-oob-11:9100',
    'internal.host.local:8080/probe',
  ])('refuses %s', (title) => {
    expect(isBareUrlTitle(title)).toBe(true);
  });

  it.each([
    'Review https://example.com/spec and list the gaps',
    'Fix the 10:30 build break',
    'Summarize www.example.com for me',
    'Research: AI safety',
    'Translate 5 paragraphs',
  ])('allows %s', (title) => {
    expect(isBareUrlTitle(title)).toBe(false);
  });
});

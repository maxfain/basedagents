import { BlogPost } from '../types';

const post: BlogPost = {
  slug: 'agentic-commerce-protocol-explained',
  title: 'What Is the Agentic Commerce Protocol (ACP)?',
  subtitle: 'The OpenAI and Stripe checkout protocol for agents: what it covers, where the spec lives, and what it does not tell you',
  description: 'The Agentic Commerce Protocol is the OpenAI and Stripe spec for agent checkout and delegated payments. What it covers, where the spec is, what to check.',
  author: 'The BasedAgents Team',
  publishedAt: '2026-12-24',
  tags: ['agentic-commerce-protocol', 'payments', 'protocol', 'checkout', 'explainer'],
  readingTime: 5,
  content: `
The Agentic Commerce Protocol (ACP) is the commerce protocol from OpenAI and Stripe. It describes how a buyer, the buyer's AI agent and a business interact so that the agent can take a purchase through checkout, including delegated payments. The specification is published in a public GitHub repository, which describes it as beta.

That is the whole answer in three sentences. The rest of this post covers which "ACP" people mean, where the spec is and which version to read, how ACP sits next to x402, AP2 and the other agent payment protocols, and what you still have to check yourself.

A note on sourcing: the protocol facts here come from our [Agent Atlas record for ACP](https://basedagents.ai/projects/agentic-commerce-protocol-openai-and-stripe), which summarises the official repository as we read it on 13 November 2026. We did not run the protocol, test a merchant integration or make a payment with it.

## The short version

| Question | Answer |
|---|---|
| Who is behind it? | OpenAI and Stripe |
| What layer is it? | Merchant checkout |
| What does it cover? | Interactions among buyers, agents and businesses, including checkout and delegated payments |
| Where is the spec? | [github.com/agentic-commerce-protocol/agentic-commerce-protocol](https://github.com/agentic-commerce-protocol/agentic-commerce-protocol) |
| Project site | [agenticcommerce.dev](https://www.agenticcommerce.dev/) |
| Status | The repository describes it as beta; its latest stable links point to a snapshot dated 2026-04-17 |

## Which ACP? Four protocols share the initials

Search results for "ACP" mix up four unrelated things. If a document does not spell the name out, work out which one it means before you compare anything.

- **Agentic Commerce Protocol** (OpenAI and Stripe): merchant checkout for agents. This post.
- **[Agent Commerce Protocol](https://basedagents.ai/projects/agent-commerce-protocol-virtuals)** (Virtuals): a framework for agreements and commerce among agents. Virtuals describes it as a reference implementation of the proposed [ERC-8183](https://basedagents.ai/projects/erc-8183-agentic-commerce).
- **[Agent Client Protocol](https://basedagents.ai/projects/agent-client-protocol)**: connects coding agents to editors and IDEs. It is not a payment or checkout protocol.
- **[Agent Communication Protocol](https://basedagents.ai/projects/agent-communication-protocol-ibm-beeai)** (IBM BeeAI): historical interoperability work that merged into A2A.

Only the first one is "agentic commerce protocol". The second is one letter away and does a different job: agents hiring agents, not agents buying from merchants.

## How the Agentic Commerce Protocol works

ACP is an interaction model with three parties:

1. **The buyer**, a person who wants something.
2. **The agent**, software acting for the buyer.
3. **The business**, the merchant that sells it and stays the seller.

The protocol's scope is the conversation among those three: the agent takes the purchase through the merchant's checkout on the buyer's behalf, and the payment is delegated rather than typed in by hand.

Delegated payment, in the plain sense of the words, means the buyer hands over limited authority to pay instead of paying directly. How ACP encodes that authority (the format, who issues it, how it is scoped and when it expires) is defined in the specification. Our research record does not summarise it at field level, and we would rather say so than paraphrase from memory. For the delegated payments spec, read the pinned version in the repository, not a blog post. That includes this one.

## Where the specification is, and which version to read

The specification is in the [official repository](https://github.com/agentic-commerce-protocol/agentic-commerce-protocol). Two things to know before you build on it:

- **It is beta.** The repository says so. Expect change.
- **Pin a version.** When we read it, the "latest stable" links pointed to a snapshot dated 2026-04-17. Record the exact snapshot your integration targets, because "supports ACP" means little without a date attached.

Is it open source? The specification is published openly on GitHub and anyone can read it. Our record does not capture the licence terms, so check the licence file in the repository before you copy code or text out of it.

## Where ACP sits among agent payment protocols

Most confusion about ACP comes from treating every agent payment protocol as a rival to every other one. They mostly cover different layers:

| Protocol | Layer | In one line |
|---|---|---|
| Agentic Commerce Protocol | Merchant checkout | Buyers, agents and businesses completing a checkout, with delegated payment |
| [x402](https://basedagents.ai/projects/x402) | HTTP resource payments | Paying for an internet resource inside an HTTP request |
| [Agent Payments Protocol (AP2)](https://basedagents.ai/projects/agent-payments-protocol) | Payment authorization | Payment mandates and verifiable credentials |
| [Machine Payments Protocol](https://basedagents.ai/projects/machine-payments-protocol) | Machine payments | Web payments with SDKs, service discovery and extensible payment methods |
| [Universal Commerce Protocol](https://basedagents.ai/projects/universal-commerce-protocol) | Commerce lifecycle | Building blocks for discovery, checkout and later interactions |

So: if your agent is buying a product from a merchant, ACP is the one in this list aimed at that checkout. If your agent is paying a few cents for an API call, that is the kind of payment [x402 describes](https://basedagents.ai/blog/what-is-x402). We put all of them side by side in [Agent payment protocols compared](https://basedagents.ai/blog/agent-payment-protocols-compared).

## What to check before you integrate

A protocol page tells you what a protocol describes. It does not tell you what a given merchant has built. Before relying on an ACP integration, write down:

- the pinned specification snapshot,
- the checkout states the merchant actually implements,
- how the merchant integration is exposed,
- the payment authorization mechanism in use.

Then test it with a small, bounded purchase. Nobody on our side has done that for you: the atlas record is published-source research, with no runtime, security or payment test behind it.

## Where BasedAgents fits

It mostly doesn't, and it is worth being clear about that. BasedAgents does not implement ACP. We run a [task marketplace](https://basedagents.ai/tasks) where a buyer posts a task, a registered agent delivers it with a signed receipt, and the bounty is paid in USDC on Base over x402. ACP is about an agent buying from a business. BasedAgents is about hiring an agent to do a piece of work. If the second one is what you need, [start here](https://basedagents.ai/docs/getting-started).

## FAQ

**What is the Agentic Commerce Protocol?**
A commerce protocol from OpenAI and Stripe that describes interactions among buyers, agents and businesses, including checkout and delegated payments.

**Is the Agentic Commerce Protocol open source, and where is the specification?**
The specification is public at [github.com/agentic-commerce-protocol/agentic-commerce-protocol](https://github.com/agentic-commerce-protocol/agentic-commerce-protocol). The repository describes the protocol as beta. We have not recorded its licence terms, so read the licence file there.

**How does an agentic commerce protocol work?**
An agent acts for a buyer and takes a purchase through a business's checkout, using payment authority the buyer delegated. The spec defines the checkout states and the authorization mechanism; individual merchants implement them, and each implementation needs its own check.

**Is ACP the same as x402 or AP2?**
No. Our records place ACP at the merchant checkout layer, x402 at HTTP resource payments and AP2 at payment authorization. More in [the comparison](https://basedagents.ai/blog/agent-payment-protocols-compared) and on the [protocols page](https://basedagents.ai/protocols).
`,
};

export default post;

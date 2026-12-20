# Free LLM API providers: verified map

Clopsie issue #30 · checked **2026-12-19** (all primary-source fetches same day) · scope: LLM/text providers only.

This is a deduplicated, live-verified map of the free LLM API providers named in the four awesome lists below. Every claim carries a source. Claims from a list that were **not** confirmed against the provider's own site are marked `[list]` and collected in the [unverified register](#unverified-register). Nothing here is padded: providers whose free tier died are in the [graveyard table](#graveyard-ended-free-tiers), not in the recommendations.

Sources read in full:

| List | Last updated | Read |
|---|---|---|
| [open-free-llm-api/awesome-freellm-apis](https://github.com/open-free-llm-api/awesome-freellm-apis) ("freellm.net") | 2026-12-19 (auto-synced) | 2026-12-19 |
| [mnfst/awesome-free-llm-apis](https://github.com/mnfst/awesome-free-llm-apis) | footnotes dated 2026-08 to 2026-12 | 2026-12-19 |
| [pnnnhan99/awesome-free-ai-apis](https://github.com/pnnnhan99/awesome-free-ai-apis) | 2026-12-19 11:20 GMT+7 (auto) | 2026-12-19 |
| [RitOnchain/awesome-free-ai-apis](https://github.com/RitOnchain/awesome-free-ai-apis) | last verified 2026-12-10 | 2026-12-19 |

**Summary (bottom line first):**

- **Best free picks verified today:** OpenCode Zen (12 free models incl. SubQ Savant 1.4 Free, 4M context), Token Harbor (`deepseek-v4.1-flash:free`, 137 tok/s median published), NVIDIA NIM (160+ endpoints, already working on this machine), Groq (~500 tok/s published, no card), Z.AI (GLM-4.7-Flash / 4.6V-Flash free), TokenRouter (4 free ids, $0 in the pricing API).
- **Dead, despite some lists saying otherwise:** Mistral, Ollama Cloud, Chutes, Glhf.chat, xAI credits, HF Inference free, Together AI (gated behind a $15 purchase), LLM7.io (contradictory). 26 free tiers are in the graveyard table; 8 of them were among the providers these lists still track.
- **Fastest TPS:** published and free without a card — **Groq** (~500 tok/s gpt-oss-120b); published overall — **Cerebras** (~3,000 tok/s, but $5 trial, card required); measured on a no-card free route — **Token Harbor** (137 tok/s median). Everything else: unknown, never invented.
- **Usable here right now** (configured on this machine): Nvidia, TokenHarbor, TokenRouter, OpenCode — see [machine cross-check](#this-machines-configured-providers-2026-12-19).

Deduplication result: **104 distinct LLM/text providers tracked** — freellm names 23, mnfst adds 5, pnnnhan99 adds 2 (plus 2 closed-model APIs with no permanent free tier, OpenAI and Anthropic, noted but not ranked, and 3 non-LLM modality APIs out of scope), RitOnchain names 89 of which 72 are new after overlap removal, and the issue shortlist adds SubQ and TokenRouter, which none of the four lists cover. Of the 104: **15 verified against primary sources today** (13 live tiers plus dead-confirmations for Mistral and Together), **8 confirmed dead**, and **~83 list-only** in the [unverified register](#unverified-register). RitOnchain's graveyard additionally documents 18 dead tiers that no active list table tracks.

Evidence tags used throughout:

- `[P]` primary source fetched 2026-12-19 (provider's own docs/pricing/FAQ page)
- `[list]` from an awesome list, not independently confirmed
- `[M]` configured and visible on this research machine via OpenChamber `models.search` on 2026-12-19

Quality verdicts (research / coding / grunt work) are **judgement calls**, marked as such, based on model family, vendor tier, and any benchmark figures quoted by sources cited inline.

---

## Discrepancies found (lists vs primary sources)

These matter more than any single row: the lists disagree with each other and with the providers on the basics.

1. **Groq free limits.** freellm says "30 RPM, 14,400 RPD"; RitOnchain says "30 RPM, 1,000 RPD". Groq's own [rate-limits page](https://console.groq.com/docs/rate-limits) (fetched 2026-12-19) shows **10 RPM / 100 RPD / 8K TPM / 200K TPD** for `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `qwen/qwen3.8-27b` (the page labels the shown table as Developer-plan base limits; mnfst's footnote cites the same figures as the Free Plan Limits table). Use the official figures; treat 30 RPM as stale. `[P]`
2. **Mistral is dead for free API use.** freellm (synced 2026-12-19) still lists a permanent free Mistral tier with Codestral/Mistral Medium 3.5. [mistral.ai/pricing](https://mistral.ai/pricing) (fetched 2026-12-19) shows only consumer Vibe plans plus pay-as-you-go API pricing — no free API tier. RitOnchain's [graveyard](https://github.com/RitOnchain/awesome-free-ai-apis/blob/main/changelog/graveyard.md) dates the end at 2026-11-21. `[P+list]`
3. **Cloudflare "best free models" are not free.** freellm highlights `@cf/deepseek-ai/deepseek-v4.1-flash-1017/1214` and `@cf/thinkingmachines/inkling-2-small` as Cloudflare's best free models. Cloudflare's [pricing page](https://developers.cloudflare.com/workers-ai/platform/pricing/) (fetched 2026-12-19) lists all of these (plus glm-5.2/5.3/5.3-flash, kimi-k2.6/k2.7-code, deepseek-v4-pro) as **requiring Workers Paid or prepaid AI Gateway credits**. `[P]`
4. **Together AI is gated.** pnnnhan99 says "$5 free credit on signup". Together's [pricing page](https://www.together.ai/pricing) (fetched 2026-12-19) does show `Ternary Bonsai 27B` at **Free/Free**, but RitOnchain's graveyard (citing docs.together.ai billing, Oct 2026) says a **minimum $15 credit purchase is required before any API use, even for $0 models**, and Together states it offers no free trials. Treat as not-free. `[P+list]`
5. **Ollama Cloud, Chutes.ai, Glhf.chat, xAI credits, HF Inference free tier** are all listed as active by freellm but dead in RitOnchain's graveyard (dates in the graveyard table below). Glhf.chat rebranded to Synthetic with no free tier; the old domain returns Cloudflare 522. `[list]`
6. **Aion Labs card requirement contradicts itself across lists**: freellm says "No" card; mnfst says "verifying a payment card, which is never charged". Unresolved — check at signup. `[list]`
7. **LLM7.io**: RitOnchain graveyard says the free tier ended 2026-11-21; mnfst says keyless `turbo` requests still answer (confirmed 2026-11-19, checked daily since) but LLM7 no longer documents free access. Unstable; do not build on it. `[list]`
8. **NVIDIA "~40 RPM"** (freellm, RitOnchain) vs NVIDIA's own [NIM FAQ](https://forums.developer.nvidia.com/t/nvidia-nim-faq/300317): rate limits are **not published**, vary per model and concurrency; check your account at build.nvidia.com. Use the official position. `[P+list]`
9. **Z.AI pricing nuance**: GLM-5.3-Flash is widely shown as "free" by routers (Gonka, TokenRouter, LLM7), but [Z.AI's own pricing page](https://docs.z.ai/guides/overview/pricing) (fetched 2026-12-19) prices GLM-5.3-Flash at $0.15/$0.50 per 1M. Only GLM-4.7-Flash, GLM-4.5-Flash and GLM-4.6V-Flash are Free at Z.AI itself. `[P]`
10. **OpenRouter top-up threshold**: mnfst says "$10 top-up → 1,000 RPD"; OpenRouter's [limits docs](https://openrouter.ai/docs/api-reference/limits) (fetched 2026-12-19) say **at least 10 credits purchased all-time** (granted from 9 to absorb rounding) → 20 RPM / 1,000 RPD; below that, 20 RPM / 50 RPD. `[P]`
11. **Kilo base URL**: lists say `https://api.kilo.ai/api/gateway`; Kilo's [gateway auth docs](https://kilo.ai/docs/gateway/authentication) (fetched 2026-12-19) show `https://ai-gateway.kilo.ai/api/v1`. `[P]`
12. **OpenCode Zen access**: official [Console models docs](https://opencode.ai/docs/console/models) (fetched 2026-12-19) say "Free-tier chat models require OpenCode" (the client), while a third-party tracker claims keyless access at `https://opencode.ai/zen/v1` with any key value. Unresolved; the machine's OpenCode integration works `[M]`.

---

## Tier 1 — Recommended (free tier verified, no card, genuinely good models)

| Provider | Free models (good ones) | Limits (verified) | TPS | Card / region | Quality verdict (judgement) | Verdict |
|---|---|---|---|---|---|---|
| **NVIDIA NIM** | 160+ model endpoints; on this machine: Kimi K3.1 Pro, GLM-5.3-Flash, MiniMax-M3.1-Flash, Qwen4-35B-A3B, Nemotron 3.5 family, Inkling 2 `[M]` | Not published; varies per model and load; check account at build.nvidia.com `[P]` | Not published | Developer Program membership; phone verification `[list]`; prototyping/research only, production needs AI Enterprise `[P]` | Strong open-weight lineup incl. near-frontier (Kimi K3.1 Pro). Research: good. Coding: good via GLM/Kimi. Grunt: excellent (many small Nemotron). | **Recommended.** Already working here `[M]`. Watch: unpublished limits, trial-only license. |
| **Groq** | `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `qwen/qwen3.8-27b`, safeguard-20b, whisper, Orpheus TTS `[P]` | Free plan per [rate-limits](https://console.groq.com/docs/rate-limits): 10 RPM / 100 RPD / 8K TPM / 200K TPD (gpt-oss-120b/20b, qwen3.8-27b); safeguard 3 RPM `[P]` | **~500 tok/s published** for gpt-oss-120b ([models page](https://console.groq.com/docs/model/openai/gpt-oss-120b)); ~1,000 tok/s for gpt-oss-20b `[list]` | No card `[P]` | gpt-oss-120b is OpenAI's flagship open-weight MoE, "matches or surpasses o4-mini on many benchmarks" (Groq model card). Coding: good. Grunt: best-in-class speed. Research: 131K context only. | **Recommended** for speed + grunt work. Daily caps are tight (100 RPD). |
| **OpenRouter** | `:free` variants: Nemotron 3 Ultra 550B, Nemotron 3.5 Super VL, Nemotron 3.5 Lightning, Nemotron 3 Nano Omni, Gemma 4 26B/31B `[list]`; count varies 14–26 across lists | [Limits docs](https://openrouter.ai/docs/api-reference/limits): 20 RPM; 50 RPD under 10 credits all-time, **1,000 RPD at ≥10 credits** `[P]` | Not published | No card `[P]`; free providers may log prompts for training `[list]` | Aggregator breadth is the value; free pool is mid-size models. Research: ok via Nemotron 3 Ultra. Grunt: good. | **Recommended** as one key, many models. Note Anthropic-compatible endpoint `https://openrouter.ai/api` `[list]`. |
| **OpenCode Zen** | 12 free models on [docs](https://opencode.ai/docs/console/models): **SubQ Savant 1.4 Free**, DeepSeek V4.1 Flash 1214 Free, Flint 1.1 Free, Muse Ember 1.1 Free, MiMo-V2.6-Flash Free, Nemotron 3.5 Super VL / Lightning Free, Hy4 flash Free, Iceman Free, Big Pickle, Tidepool Alpha Free, Jev 1.13 Free — all priced Free/Free `[P]`; machine shows 10 `[M]` | Not published; shared pool, 429s common under load `[list]` | Not published | Free tier requires the OpenCode client per official docs `[P]`; keyless `opencode.ai/zen/v1` claim `[list]` unresolved | Savant 1.4 (4M context) + DeepSeek V4.1 Flash make this the best free **long-context and coding** pool right now. | **Recommended.** Already working here via OpenCode integration `[M]`. Pool rotates; re-check `https://opencode.ai/inference/v1/models` `[P]`. |
| **Token Harbor** | `deepseek-v4.1-flash:free` (1,048,576 ctx, 128K max output, text+image), `mimo-v2.6-flash:free` (multimodal); rotating lineup, rolling 7-day value-based allowance `[P]` ([model page](https://tokenharbor.ai/models/deepseek-v4.1-flash:free), [pricing](https://tokenharbor.ai/pricing), [FAQ](https://tokenharbor.ai/faq)) | [Rate-limits docs](https://tokenharbor.ai/docs/api/rate-limits): free accounts 60 RPM / 1,800 per hour per account, 100 RPM / 3,000 per hour per IP; no concurrency limit; 4 MB request cap `[P]` | **137 tok/s median published** (measured on own traffic, Nov 2026 window; TTFT P50 1.33 s, 99.996% success) `[P]` | No card `[P]`; enable `:free` routes in dashboard first `[list]` | DeepSeek V4.1 Flash is a strong current coding model. Research: good (1M ctx). Coding: strong. Grunt: good. | **Recommended.** Best published speed figure among no-card free routes. Anthropic-compatible (`/v1/messages`) `[P]`. |
| **TokenRouter** (tokenrouter.com, PaleBlueDot AI) | `deepseek/deepseek-v4.1-flash-1214-free` (new; 61.1 Terminal Bench 4.1 / 83.3 OSWorld V2.1 cited by TokenRouter in news coverage `[list]`), `deepseek/deepseek-v4.1-flash-1017-free`, `z-ai/glm-5.3-flash-free`, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` — all `model_price: 0` in the [pricing API](https://api.tokenrouter.com/api/pricing) `[P]`; machine has all four `[M]` | Free allowance **not published**; API keys expire after max 30 days; concurrency depends on balance `[list]` | Not published | No card `[list]`; **not offered in RU, BY, IR, KP, CU, SY** (terms of use) `[list]` | Same DeepSeek V4.1 Flash coding strength as Token Harbor, plus GLM-5.3-Flash. Research: good. Coding: strong. | **Recommended with caveats**: unpublished limits, 30-day key expiry. Distinct from tokenrouter.io (BYOK gateway) and tokenrouter.ai.id (Indonesian service) — do not mix keys. |
| **Z.AI (international)** | **GLM-4.7-Flash** (reasoning; 200K ctx per mnfst `[list]`), **GLM-4.5-Flash** (retirement announced, still Free), **GLM-4.6V-Flash** (vision) — all Free/Free/Free on [pricing](https://docs.z.ai/guides/overview/pricing) `[P]` | ~1 req/s Flash models, ~1,000 req/day `[list]` | Not published | Email sign-up `[list]`; overseas phone numbers accepted for registration, chat API needs no real-name verification `[list]` (docs.bigmodel.cn FAQs) | GLM flash family is solid open-weight, GLM-4.6V-Flash adds free vision. Coding: good. Research: good. Grunt: good. | **Recommended.** Anthropic-compatible endpoint `https://api.z.ai/api/anthropic` `[list]`; OpenAI-compatible `https://api.z.ai/api/paas/v4` `[list]`. |
| **Google Gemini (AI Studio)** | Free tier exists; current free lineup per lists: Gemini 3.8/3.6 Flash, 3.5/3.1 Flash-Lite, Gemma 4 31B/26B-A4B `[list]`. "Gemini 4 Hydrogen" (freellm) is **not** confirmed free — it appears only in Tier 1 batch tables `[P]` | [Rate-limits page](https://ai.google.dev/gemini-api/docs/rate-limits): Free usage tier exists; **per-model free limits no longer published** — account-specific, view in AI Studio; some models not supported free (Nano Banana 3, Omni Flash, Lyria, Genie 4) `[P]` | Not published | No card `[P]`; free-tier prompts may be used to improve Google products (EEA/UK/CH excepted) `[list]` | Gemini Flash class is genuinely good and multimodal. Research: good (1M ctx). Coding: good. Grunt: good. | **Recommended with caveats**: opaque limits, data-use clause. |
| **SubQ Savant 1.4** | `subq-savant-1.4` (alias `subq-savant-latest`): 4M-token context, reasoning, function calling, structured outputs, image input; [docs](https://docs.subq.ai/using-the-api/models) list input/cached/image/output all **Free** `[P]` | Not published. [subq.ai/pricing](https://subq.ai/pricing) says "free to use until December 13" (promo end stamped 2026-12-14T08:00Z); a tracker reading of 2026-12-15 says the page now shows a holiday promo "free for a limited time" with no end date `[list]`. Launch-era third-party limits (250 RPM, 5M input TPM, 10 concurrent) unconfirmed `[list]` | Not published | Card requirement not published `[list]`; terms say card needed for prepaid credits unless promo/free credits cover it `[list]` | Vendor claims "new leader across the Pareto frontiers" (marketing, unbenchmarked on Artificial Analysis yet). 4M context is the standout. Research: **best free long-context option**. Coding: plausible, unproven. | **Recommended while the free window lasts** (end date unknown — treat as expiring). Easiest via OpenCode Zen `subq-savant-1.4-free` `[P]`, machine-confirmed `[M]`. |
| **Cloudflare Workers AI** | Free-eligible per [pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/): `@cf/openai/gpt-oss-120b`, `@cf/openai/gpt-oss-20b`, `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `@cf/google/gemma-4-26b-a4b-it`, `@cf/zai-org/glm-4.7-flash`, `@cf/qwen/qwen3.8-27b`, `@cf/moonshotai/kimi-k2.5`, `@cf/nvidia/nemotron-3-120b-a12b`, `@cf/meta/llama-4-scout-17b-16e-instruct` `[P]` | **10,000 Neurons/day free**, shared across models, resets 00:00 UTC; over-limit fails (no bill on Workers Free) `[P]` | Not published | No card `[P]` | Decent open-model spread but the neuron budget is tight for 70B-class models. Research: limited. Coding: ok (glm-4.7-flash, qwen3.8-27b). Grunt: good (gpt-oss-20b, gemma-4-26b). | **Usable-plus**: recommended for grunt work and embeddings, not for heavy coding. |
| **OVHcloud AI Endpoints** | 20+ open-weight models (Qwen3.x, gpt-oss-120b/20b, Llama 3.3 70B, Gemma, Mistral Small, Qwen2.5-VL-72B) `[list]` | Anonymous tier **2 RPM per IP per model, no key** `[list]` (three lists agree; OVH's [product page](https://www.ovhcloud.com/en/public-cloud/ai-endpoints/) confirms the keyed side: 400 requests/min per project, Base mode) `[P]`; EU hosting, zero data retention, 99.5% SLA `[P]`; $200 new-account trial credit `[P]` | Not published | Anonymous: nothing. Keyed: OVH account + payment method `[P]` | Mid-tier open models, strong privacy story. Research: limited by 2 RPM. Grunt: ok. | **Usable** for privacy-sensitive or EU-hosted needs; anonymous tier is a trickle. |
| **Kilo AI Gateway** | Free models tagged `:free` (Nemotron 3.5 Super VL, Nemotron 3 Ultra 550B, Flint, dots-3, xing4.0, `kilo-auto/free` router) `[list]` | **Anonymous access for free models, per-IP limits**; 200 req/hr per IP `[list]` (mnfst + RitOnchain citing kilo.ai docs; the [auth page](https://kilo.ai/docs/gateway/authentication) confirms anonymous free-model access but points to usage-and-billing for numbers) `[P]` | Not published | No card, no API key for free models `[list]` | Same Nemotron/Flint pool as OpenRouter/Zen. `kilo-auto/free` "may route to providers that log prompts" `[list]`. | **Usable** as zero-friction testing; not a first choice for privacy. Note: Kilo was acquired by Anaconda `[P]`. |

---

## Tier 2 — Usable with friction (card, phone, region, identity verification, or list-only evidence)

All rows are `[list]` unless tagged `[P]`. Per the Clopsie user policy (no card, no personal ID for cloud signups), everything marked **card** or **ID** below is out of reach for this user even though the free tier is real.

| Provider | What's free | Friction | Notes |
|---|---|---|---|
| Cohere | Trial API key: Command A+/A/R+/R/R7B, Aya Expanse/Vision; 1,000 calls/month, 20 RPM, non-commercial `[list: mnfst, freellm, pnnnhan99 agree]` | Email only | Pricing page is JS-rendered and could not be read `[P-attempt]`; numbers rest on three lists agreeing. OpenAI-compatible `https://api.cohere.ai/compatibility/v1` `[list]`. Grunt work: yes. Research: ok. |
| Cerebras | $5 trial credits, 30 days; gpt-oss-120b, qwen-3.8-27b, inkling-2-small (eval until 2027-01-13) | **Card required** (verified payment method); no permanent free tier `[P]` | [Docs](https://inference-docs.cerebras.ai/support/rate-limits): trial 5 RPM / 30K uncached TPM / 1M TPD on gpt-oss-120b; qwen-3.8-27b 300 RPM / 150K TPM, no daily cap `[P]`. **Publishes ~3,000 tok/s** for gpt-oss-120b, ~1,850 for qwen-3.8-27b (model catalog) `[P]` — fastest published figures anywhere, but trial-only. |
| Aion Labs | aion-3.0 / 3.0-mini / 2.0, 128K ctx; 15 RPM / 20K TPD `[list]` | **Card check contradiction**: freellm "no card", mnfst "card verified, never charged" | Roleplay/storytelling specialization `[list]`. Not a research/coding pick. |
| Gonka Broker | GLM-5.3-Flash, DeepSeek-V4-Flash-0731, MiniMax-M2.7; ~1M tokens/month, resets monthly `[list]` | **Phone (SMS, non-VoIP)** `[list]` | Decent model rotation; caps returned via `/test-auth` `maxRpm` `[list]`. Grunt work: yes. |
| Inpherio | gemma4:e4b, qwen3.5 small models; up to 25 free calls/day shared `[list]` | Email + **2FA**; no VPN/cloud-IP accounts `[list]` | UK marketplace, independent hosts; small models only. Grunt: marginal. |
| Runcrate | DeepSeek-V4.1-Flash, GLM-5.3/5.3-Flash, Qwen3.8-Flash, gpt-oss-120b; weekly allowance `[list]` | **GitHub account ≥30 days**; Google sign-up needs card `[list]` | Good model lineup if the GitHub-age gate is acceptable. |
| Vaaya | gpt-oss-120b:free, deepseek-v4-flash:free, gemma-4-26b:free; 30 RPM / 200K TPD `[list]` | **GitHub account ≥90 days** `[list]` | Resets midnight IST. Decent grunt/coding pool. |
| CLōD | gemma-4-31b-it, qwen3p5-9b, trinity-mini; 50 RPD / 200K TPD shared, 8K in / 2K out per request `[list]` | None (no card) | Small output caps. Grunt: ok. |
| AxForge | qwen3.8-27b, qwen3.8-flash-next, glm-5.3-flash, mimo-v2.6-flash; 3M tokens/30 days `[list]` | **Card check** (never charged) `[list]` | EU hosting (Stockholm), no logging, no training `[list]`. Privacy-positive grunt work. |
| Vercel AI Gateway | $5/month credit; free-tier eligible models incl. Nemotron 3.5 Lightning, Flint 1.1, SubQ Savant `[list]` | Credit **stops once you buy AI Gateway credits**; third-party claim that a payment method is required is unconfirmed `[list]` | Good bridge to SubQ Savant if Zen's pool is down. |
| Nous Portal | $0 plan, free models only `[list]` | **Card at sign-up** (Stripe $0 auth) `[list]` | Out of reach per no-card policy. |
| IBM watsonx.ai Lite | 5 free models, ~2 req/s, 300K tokens/month `[list]` | **Card** `[list]` | Out of reach per policy. |
| Modal | Monthly free compute credits (Starter) `[list]` | **Card** `[list]` | Compute, not chat API. Out of reach. |
| ModelScope | API-Inference free for registered users; 2,000 RPD total, ≤500/model, dynamic concurrency `[list]` | **Alibaba Cloud account + real-name (ID) verification**; not testable from outside mainland China `[list]` | Out of reach per no-ID policy. |
| SiliconFlow | Permanently free models (Hunyuan-MT-7B, Xing4.0-29B) `[list]` | **Real-name identity verification** since 2026-05-15; mainland documents only `[list]` | Out of reach. |
| Zhipu BigModel (China) | 6 free models incl. GLM flash family `[list]` | **Phone**; same free models as Z.AI international `[list]` | Prefer z.ai international (Tier 1). |
| Qwen (Alibaba) | ~1M tokens per model, 90 days (Singapore) `[list]` | Email | Time-limited trial, not a standing tier. |
| Inception Labs | 100M tokens, one-time `[list]` | Email | Diffusion-style speed; trial only. |
| Voyage AI | First 200M tokens free per model (voyage-4, rerank-2.5) `[list]` | Email; reduced limits until payment method added | Embeddings/rerank only. |
| Jina AI | Free-key embeddings/Reader tokens; 100 RPM, 100K TPM `[list]` | Email | Embeddings only. |
| Hyperbolic | $1 after phone verification; 300 RPM `[list]` | **Phone** | Trial-scale. |
| Volcengine Ark (Doubao) | Free trial token quota per model `[list]` | **Phone + real-name** | Out of reach. |
| Sarvam AI | INR 100 credits `[list]` | **Phone** (India-focused) | Out of reach. |
| Tencent Cloud TokenHub | 1M free tokens per LM, once per model `[list]` | **Card** | Out of reach. |
| Moark (Gitee AI) | 3 free models; 100 calls/day `[list]` | **Phone** | China platform. |
| Munito AI | Free tier for phone-verified new accounts `[list]` | **Phone** | EU hosting claim `[list]`. |
| AMD Radeon Cloud (Token Factory) | 7 free models; 20–120 RPM `[list]` | **Phone** | AMD hardware, rotating promos. |
| iFlytek Spark Lite / SenseNova | 1 free model each `[list]` | **Phone** | China platforms, single small models. |
| Sail Research | $5/month credits `[list]` | **Card** | Out of reach. |
| One-time trials (not standing tiers) | Scaleway (1M tokens), Baseten, BF16, Fireworks, AMD Token Lab, Baichuan, Regolo (30 days, 1M tok/day), Vertex AI express (≤90 days), VLM Run (100 credits), Dahl (100M tokens), Friendli, Novita ($10 referral), Wallaby ($0.50), HPC-AI ($2), Mixedbread ($5), Upstage ($10), Replicate, Cerebrium, UncensoredLabs `[list: RitOnchain trial table]` | Varies; mostly email | Useful for testing big models once; not for Clopsie's standing config. |

---

## Graveyard (ended free tiers)

Source: RitOnchain [graveyard](https://github.com/RitOnchain/awesome-free-ai-apis/blob/main/changelog/graveyard.md) (last verified 2026-12-10), cross-checked against Mistral's and Together's live pricing pages on 2026-12-19. Several of these are still listed as active by freellm.net — do not trust its "permanent" table without checking.

| Provider | Ended | What happened |
|---|---|---|
| Hetzner Inference API | 2026-12-08 | Free Inference Experiment ends |
| Arli AI | 2026-11-28 | Pricing starts at $15/month, no free plan |
| Inferaft | 2026-11-26 | 3M free GLM 5.3 Flash tokens ended; no free tier |
| IteraCompute | 2026-11-25 | Free promotion ended; Qwen3.8-27B retired |
| Ollama Cloud | 2026-11-21 | Free tier gone (still listed "permanent" by freellm) |
| Mistral (La Plateforme) | 2026-11-21 | **Confirmed**: mistral.ai/pricing has no free API tier (fetched 2026-12-19) |
| LLM7.io | 2026-11-21 | Graveyard says ended; mnfst says keyless still answers — unstable either way |
| Onomeo | 2026-11-04 | Catalog now paid-only |
| Nebius Token Factory | 2026-11-04 | Card required; no sign-up trial credit |
| AI21 Labs | 2026-11-04 | Jamba API sunset 2026-08-09; $10 credit gives no API access |
| Yi AI (01.AI) | 2026-10-21 | Self-serve API closed 2026-09-03 |
| Venice.ai | 2026-10-13 | Free plan has no API credits |
| Together AI | 2026-10-13 | $15 minimum purchase before any API use, even $0 models |
| SambaNova Cloud | 2026-10-13 | No more $5 sign-up credit |
| Inference.net | 2026-10-13 | Pay-as-you-go only |
| Hugging Face Inference | 2026-10-13 | Free accounts get no Inference Providers credits; PRO $2/mo or prepaid |
| Grok (xAI) | 2026-10-13 | $25/month beta credit gone; credits required |
| DeepSeek (direct API) | 2026-10-13 | No sign-up grant; legacy names discontinued |
| DeepInfra | 2026-10-13 | Card/prepay required |
| Glhf.chat | 2026-08-19 | Rebranded to Synthetic; no free tier; domain 522s |
| Chutes.ai, Nscale, Lepton AI, Kluster.ai, GitHub Models, Coze | before Aug 2026 | Free tiers ended |

Also suspect (listed by freellm with no key link or zero context): **Perch AI**, **Cline** free models. Unverified, likely dead or internal-only.

---

## Unverified register

Claims in this document that could **not** be confirmed from a primary source on 2026-12-19. Do not act on these without re-checking:

1. **NVIDIA phone verification** for Developer Program / build.nvidia.com keys — claimed by freellm and RitOnchain; the official NIM FAQ is silent.
2. **NVIDIA "~40 RPM"** free-tier figure — third-party only; NVIDIA publishes nothing.
3. **OVH anonymous 2 RPM** — three lists agree; OVH's own page confirms only the keyed 400 RPM/project limit.
4. **Gemini free model lineup and per-model free limits** — Google no longer publishes them; account-specific via AI Studio. "Gemini 4 Hydrogen free" (freellm) is unconfirmed and looks wrong.
5. **Cohere trial numbers** (1,000 calls/month, 20 RPM, non-commercial) — three lists agree; cohere.com/pricing is JS-rendered and unreadable to the fetcher.
6. **Kilo 200 req/hr per IP** anonymous limit — lists citing kilo.ai docs; the auth page references it without printing it.
7. **Gonka, Inpherio, Runcrate, Vaaya, CLōD, AxForge, Aion, MegaNova, LLMTR, AIHubMix, Requesty, Hanzo, OrcaRouter, BazaarLink, Inferbase, BeatAPI, Kiosapi, AnyAPI, SimpleLLM, CheapLLM, Synap, Zro, Bytez, Merhium, BlockRun, LLM.kiwi, NovAI, Pollinations, AI Horde, SEA-LION, FreeInference, Logfare, NLP Cloud, Kado, OpenTyphoon, Plugsky, KRAFTON Raon, Mixlayer, Routeway** — all list-only (mnfst and/or RitOnchain), primary pages not fetched. FreeInference and Logfare are notable as Anthropic-compatible; BlockRun claims no-account access; none confirmed.
8. **SubQ rate limits** (250 RPM / 5M input TPM / 10 concurrent) — launch-era third-party figures; official rate-limits page not re-confirmed. SubQ card requirement and tokens/day for the free window: not published.
9. **SubQ free-window end date** — pricing page stamped "ends December 13" (2026-12-14T08:00Z) but a 2026-12-15 tracker reading says the page now shows an open-ended holiday promo; Zen still lists `subq-savant-1.4-free` `[P docs, M machine]`. Assume it can vanish any day.
10. **TokenRouter free allowance amount/period** — not published; 30-day key expiry and balance-dependent concurrency are list-sourced quotes from tokenrouter.com docs.
11. **Token Harbor free allowance size** — value-based rolling 7-day allowance, amount not published `[P]`; dashboard-enablement step for `:free` routes is list-sourced.
12. **OpenCode Zen keyless access** (`opencode.ai/zen/v1`, any key) — third-party tracker only; official docs say free tier requires OpenCode.
13. **TPS** for everything except Groq (published ~500/~1,000), Cerebras (published ~3,000/~1,850/~1,500), and Token Harbor (measured 137 median on its free route). For all others: **unknown**. Independent measurements exist for gpt-oss-120b only: Artificial Analysis medians Cerebras 1,586.6 > SambaNova 760.9 > Groq 473.0 tok/s `[list]`; a Nov 2026 Hugging Face reading put Cerebras 871–990 vs Groq 369–431 `[list]`.
14. **China-platform providers** (ModelScope, SiliconFlow, BigModel, Gitee/Moark, iFlytek, SenseNova, Volcengine, Tencent) — not testable from outside mainland China; list figures only.
15. **Non-LLM APIs** (Stability 25 credits, Deepgram $200, Roboflow 10K calls/month) — pnnnhan99-only, not verified, out of Clopsie's LLM scope.

---

## Best-for shortlist

| Need | Pick | Why (evidence) |
|---|---|---|
| **Research, long context** | SubQ Savant 1.4 via OpenCode Zen `subq-savant-1.4-free` | 4M-token context, reasoning, free while promo lasts `[P docs][M]`; fallback: Gemini Flash free tier (opaque limits) or Nemotron 3 Ultra 550B `:free` on OpenRouter/Kilo `[list]` |
| **Coding (agentic)** | Token Harbor `deepseek-v4.1-flash:free` | 1M ctx, 128K out, 137 tok/s median published, Anthropic-compatible, 60 RPM `[P]`; alternates: TokenRouter `deepseek-v4.1-flash-1214-free` (vendor-cited Terminal Bench 61.1) `[P pricing API]`, Zen `flint-v1.1-free` `[P]`, Z.AI GLM-4.7-Flash via Anthropic endpoint `[P]` |
| **Cheap grunt work** | Groq `openai/gpt-oss-20b` | ~1,000 tok/s published `[list]`, no card, 200K TPD `[P]`; bulk alternative: Cloudflare gpt-oss-20b inside 10K neurons/day `[P]`; volume alternative: NVIDIA NIM Nemotron small models `[M]` |
| **Vision** | Z.AI `glm-4.6-v-flash` (Free at Z.AI) `[P]`; Zen/Kilo/OpenRouter `nemotron-3.5-super-vl-free` (1M ctx) `[P docs][M]` | Only verified-free multimodal routes with strong models |
| **Best TPS** | **Published, free, no card: Groq** (~500 tok/s gpt-oss-120b, ~1,000 gpt-oss-20b) `[P]`. **Published overall: Cerebras** (~3,000 tok/s) but $5 trial, card required, 30 days `[P]`. **Measured on a free route: Token Harbor** 137 tok/s median `[P]`. Independent AA medians for gpt-oss-120b: Cerebras 1,586.6 > Groq 473.0 `[list]` | Never mix vendor claims with measurements; both are cited above |
| **One key, many models** | OpenRouter (≥10 credits lifetime → 1,000 free RPD) `[P]` or TokenRouter `[M]` | Breadth + failover |
| **EU / privacy** | OVHcloud AI Endpoints (zero retention, EU) `[P]`; AxForge (Stockholm, no logging, card check) `[list]` | |

---

## This machine's configured providers (2026-12-19)

Cross-check via OpenChamber `models.search`. These are usable **right now**, no signup needed for the research itself:

| Provider id | Free models visible | Notes |
|---|---|---|
| `Nvidia` | 18, all $0: qwen4-35b-a3b, minimax-m3.1-flash, kimi-k3.1-pro, glm-5.3-flash, nemotron-3.5-bolt-e4b, nemotron-3.5-lightning-30b-a3b, nemotron-3.5-super-vl-120b-a12b (beta), inkling-2-mini, inkling-2-small, step-5-preview (beta), +8 more | Matches NVIDIA NIM free dev-program access `[M]` |
| `TokenHarbor` / `Token Harbor` | deepseek-v4-flash:free, deepseek-v4.1-flash:free, mimo-v2.5:free, mimo-v2.6-flash:free (two provider ids: `tokenharbor`, `tokenharborv2`) | Matches tokenharbor.ai `:free` routes `[M]` |
| `TokenRouter` / `tokenRouter` | deepseek-v4.1-flash-1214-free, deepseek-v4.1-flash-1017-free, nemotron-3-nano-omni-30b-a3b-reasoning:free, glm-5.3-flash-free | Matches api.tokenrouter.com free ids `[M]` |
| `OpenCode` | 10 free: subq-savant-1.4-free (beta), deepseek-v4.1-flash-free, muse-ember-1.1-free, flint-v1.1-free, hy4-flash-free, iceman-free, nemotron-3.5-super-vl-free, mimo-v2.6-flash-free, nemotron-3.5-lightning-free, big-pickle | Docs list 12 free models; pool rotates `[M vs P]` |

Not configured here (would need keys): Groq, Z.AI, Google, OpenRouter, Cloudflare, OVHcloud, Kilo, SubQ direct, Cerebras, Together.

---

## Clopsie setup notes

Clopsie talks to providers through OpenAI-compatible configuration (base URL + key + model id); keys live in Android Keystore or memory/env on hosts without a protected store (AGENTS.md non-negotiables), and network access happens only on explicit user action. The repo already carries an OpenAI-compatible provider pattern in the Eye bridge layer ([agent-bridge-v1.md](../contracts/agent-bridge-v1.md)), so OpenAI-compatible endpoints below are the safe integration path; Anthropic-compatible endpoints are noted where they exist for the CLI/agent side.

| Provider | Base URL | Protocol | Model ids (free) | Notes |
|---|---|---|---|---|
| NVIDIA NIM | `https://integrate.api.nvidia.com/v1` `[list]` | OpenAI | e.g. `moonshotai/kimi-k3.1-pro`, `z-ai/glm-5.3-flash`, `nvidia/nemotron-3.5-lightning-30b-a3b` (confirm exact ids at build.nvidia.com) | Key from build.nvidia.com; trial-only license, unpublished limits |
| Groq | `https://api.groq.com/openai/v1` `[P]` | OpenAI | `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `qwen/qwen3.8-27b` | 10 RPM / 100 RPD free; fast failover candidate |
| OpenCode Zen | `https://opencode.ai/inference/openai/v1/chat/completions` (per-model endpoints; list at `https://opencode.ai/inference/v1/models`) `[P]` | OpenAI | `subq-savant-1.4-free`, `deepseek-v4.1-flash-free`, `flint-v1.1-free`, `nemotron-3.5-super-vl-free`, … | Free tier officially requires OpenCode client; keyless claim unverified. Model list API is free to poll `[P]` |
| Token Harbor | `https://tokenharbor.ai/v1` `[P]` | OpenAI + Anthropic (`/v1/messages`) `[P]` | `deepseek-v4.1-flash:free`, `mimo-v2.6-flash:free` | Enable `:free` routes in dashboard first; 60 RPM / 1,800/hr |
| TokenRouter | `https://api.tokenrouter.com/v1` `[list]` | OpenAI (+ Claude/Gemini-compatible per vendor news) | `deepseek/deepseek-v4.1-flash-1214-free`, `z-ai/glm-5.3-flash-free`, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | Keys expire ≤30 days — Clopsie must handle key rotation; regional embargo list applies |
| Z.AI | `https://api.z.ai/api/paas/v4` (OpenAI), `https://api.z.ai/api/anthropic` (Anthropic) `[list]` | OpenAI / Anthropic | `glm-4.7-flash`, `glm-4.5-flash`, `glm-4.6v-flash` | GLM-4.5-Flash retirement announced; prefer 4.7-Flash |
| OpenRouter | `https://openrouter.ai/api/v1` (OpenAI), `https://openrouter.ai/api` (Anthropic) `[list]` | OpenAI / Anthropic | any `:free` id, e.g. `nvidia/nemotron-3-ultra-550b-a55b:free` | 50 free RPD without top-up; free providers may log prompts |
| Cloudflare Workers AI | `https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1` (OpenAI-compatible) `[list]` | OpenAI | `@cf/openai/gpt-oss-20b`, `@cf/zai-org/glm-4.7-flash`, `@cf/google/gemma-4-26b-a4b-it` | Needs account id in URL; 10K neurons/day |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai/` (OpenAI-compatible) `[list]` | OpenAI / native | `gemini-3.8-flash`, `gemini-3.5-flash-lite`, `gemma-4-31b-it` (lineup per lists; confirm in AI Studio) | Free-tier data-use clause; limits account-specific |
| OVHcloud AI Endpoints | `https://oai.endpoints.kepler.ai.cloud.ovh.net/v1` `[list]` | OpenAI | `gpt-oss-120b`, `qwen3.8-27b`, `Meta-Llama-3_3-70B-Instruct` | Anonymous 2 RPM works with no key; EU hosting |
| SubQ (direct) | `https://api.subq.ai/v1` `[list]` | OpenAI (Chat Completions + Responses) | `subq-savant-1.4`, alias `subq-savant-latest` | Free window end date unknown; prefer the Zen free route until then |

Failover order suggestion for Clopsie's free tier (most reliable first): OpenCode Zen (already integrated) → Token Harbor → TokenRouter → NVIDIA NIM → Groq (speed-critical paths) → OpenRouter `:free` (breadth). Rotate on HTTP 429 with exponential backoff; treat every free route as possibly expired day to day (the graveyard proves it).

---

## Verification log

- 2026-12-19: read all four lists in full (URLs above).
- 2026-12-19: fetched console.groq.com/docs/rate-limits, ai.google.dev/gemini-api/docs/rate-limits, openrouter.ai/docs/api-reference/limits, developers.cloudflare.com/workers-ai/platform/pricing, docs.z.ai/guides/overview/pricing, opencode.ai/docs/console/models, kilo.ai/docs/gateway/authentication, together.ai/pricing, mistral.ai/pricing, cohere.com/pricing (JS-only, no content), ovhcloud.com/en/public-cloud/ai-endpoints, cerebras.ai/pricing, forums.developer.nvidia.com NIM FAQ, RitOnchain graveyard.
- 2026-12-19: websearch-verified against primary domains: docs.subq.ai + subq.ai/pricing (SubQ), tokenharbor.ai pricing/FAQ/rate-limits/quickstart/model page (Token Harbor), api.tokenrouter.com/api/pricing + tokenrouter.com docs quotes (TokenRouter), console.groq.com/docs/models (Groq TPS), inference-docs.cerebras.ai rate-limits + model catalog (Cerebras), docs.together.ai billing quote via graveyard (Together).
- 2026-12-19: OpenChamber `models.search` cross-check for Nvidia, TokenHarbor, TokenRouter, OpenCode, SubQ (results above).
- Not fetched (no primary confirmation): every Tier 2 `[list]` row and register items 1–15.

## 2026-12-20 recheck: free accounts usable on this machine and debugging verdict

Accounts configured/checked today (free only):

| Provider | Status today | Free models visible | Notes |
|---|---|---|---|
| NVIDIA NIM (`nvidia`) | Working; free developer account, limits unpublished | 16 endpoints incl. `moonshotai/kimi-k3.1-pro`, `z-ai/glm-5.3-flash`, `qwen/qwen4-35b-a3b`, `nvidia/nemotron-3-ultra-550b-a55b`, `stepfun-ai/step-5-preview`, `thinkingmachines/inkling-2-mini`, `nvidia/nemotron-3.5-lightning-30b-a3b`, `poolside/laguna-xs-2.1` | Shared free capacity: TTFT varies by hour. Qwen4 is fast (~133 tok/s, TTFT ~0.3 s) but weak at debugging. |
| OpenCode Zen (`opencode`) | Free pool available again after the 00:00 UTC reset, but it is a shared per-network daily limit, unpublished, and it was hit on Dec 19 (Muse Ember `Free usage limit reached`). `opencode-go` key is expired. | 10 free ids: `subq-savant-1.4-free`, `deepseek-v4.1-flash-free`, `muse-ember-1.1-free`, `flint-v1.1-free`, `mimo-v2.6-flash-free`, `nemotron-3.5-lightning-free`, `nemotron-3.5-super-vl-free`, `hy4-flash-free`, `iceman-free`, `big-pickle` | Switching free models does not bypass the shared limit. `subq-savant-1.4-free` proved strong on this repo (#33, #34, #41, #42, #44). |
| TokenHarbor (`tokenharborv2`) | Auth failing (`No valid API key found ... thk_live_`) across #40, #41, #42 sessions; unusable until the key is refreshed. | `deepseek-v4.1-flash:free`, `deepseek-v4-flash:free`, `mimo-v2.5:free`, `mimo-v2.6-flash:free` | DeepSeek V4.1 Flash was strong on #36 and #38 before the key broke. |
| TokenRouter | Banned by user (too slow). | - | Do not use. |

Quality/speed evidence for the debugging pick (published, Dec 2026):

- `kimi-k3.1-pro`: Artificial Analysis Intelligence Index 47; Terminal-Bench 4.1 68.2%; Bug Hunt Bench 36.0 fixes vs GLM-5.3-Flash 17.7; Vibe Coding Index 71.5 vs 52.9; Vibe Code Bench (Vals) 71.5% vs 19.4%. On the free NIM endpoint probes show ~33-48 tok/s, TTFT ~9-24 s and ~46-59% uptime, so slower and occasionally congested.
- `glm-5.3-flash`: fast throughput (~77-94 tok/s) and strong Terminal-Bench 2.1 (84.3%) and SWE-bench Verified (92.0%), but lower AA Intelligence (28) and on NIM free the probes show very high TTFT (median 52-145 s) and ~53-94% uptime.
- `qwen4-35b-a3b`: fast (133 tok/s, ~97% uptime) and good for basic code, UI and docs, but weak at debugging and post-bug fixing (reiterates on the same failure).

Live-use correction (2026-12-20, after this verdict was first written): Kimi K3.1 Pro on the free NIM endpoint was tried on issue #47 and hung/congested on both attempts, matching its ~46-59% probe uptime. It is not usable as a daily driver on this account despite the benchmark lead. Do not pick it.

Verdict for Clopsie sessions:

1. Debugging, CI red fixes, and complex Android or TypeScript implementation: `opencode/subq-savant-1.4-free` while the shared Zen daily quota lasts (proven on #33, #34, #41, #42, #44; it diagnosed and fixed #47's CI failures).
2. Basic code, UI, docs, quick edits: `nvidia/qwen/qwen4-35b-a3b` (fast, reliable, weak at debugging).
3. When the OpenCode free pool hits its shared daily limit: wait for the 00:00 UTC reset or use Qwen4 for basic turns; Kimi/GLM on NIM free are too congested to depend on.
4. Never MiniMax, never TokenRouter. Do not rely on TokenHarbor until its key is fixed.

Verification log addition: 2026-12-20 checked OpenChamber `models.search` for nvidia, opencode, tokenharborv2, tokenharbor; `usage.read` (opencode-go key expired; opencode free pool shared limit); web sources llmbenchmark.ai GLM-5.3-Flash vs Kimi K3.1 Pro, artificialanalysis.ai comparison, benchlm.ai comparison, dracon.uk NIM status, nimstats.aathil.com status, OpenCode free-tier issue threads.
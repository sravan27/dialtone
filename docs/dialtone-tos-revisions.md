# DialTone Terms of Service — Revised Sections

**Purpose:** Replace or augment the corresponding sections in the current bytestreams ToS. The revisions below reframe the document for its actual audience — **restaurants subscribing to DialTone** — rather than end consumers, and add coverage for the B2B SaaS concerns your current ToS is silent on (data processing, uptime, AI accuracy, SMS consent allocation).

**For your lawyer:** Clauses below marked `[CONFIRM]` identify points where a licensed attorney should weigh in. Everything else is drafted to be tight, consistent with your architecture, and aligned with how comparable B2B SaaS agreements are structured.

---

## Section 4 — Fees, Billing, and Payment *(replaces current Section 4)*

**4.1 Subscription Fees.** Restaurant agrees to pay the subscription fees and any applicable usage-based fees set forth on the DialTone pricing page at [https://dialtone.menu/pricing](https://dialtone.menu/pricing), which is incorporated into these Legal Terms by reference. DialTone may update the pricing page from time to time; changes to Restaurant's subscription fees will take effect at the start of Restaurant's next billing cycle after at least thirty (30) days' notice by email.

**4.2 Billing Cycle.** Unless otherwise agreed in writing, fees are billed monthly in advance on the same calendar date each month ("Billing Date"). Usage-based fees, including call overages and add-on service fees, are billed in arrears and appear on the invoice for the following Billing Date.

**4.3 Payment Method.** Restaurant authorizes DialTone (via its payment processor, Stripe, Inc.) to charge Restaurant's designated payment method for all fees incurred under these Legal Terms. Restaurant is responsible for keeping payment method information current.

**4.4 Failed Payments.** If a payment fails, DialTone will retry the charge and notify Restaurant by email. If payment remains unsuccessful after ten (10) calendar days, DialTone may suspend the Services until payment is resolved. Accounts delinquent more than thirty (30) days may be terminated, and any outstanding balance remains due.

**4.5 Taxes.** All fees are exclusive of taxes. Restaurant is responsible for all applicable sales, use, VAT, and similar taxes, other than taxes based on DialTone's net income.

**4.6 Refunds.** Subscription fees are non-refundable except where required by applicable law. Usage-based fees are non-refundable once incurred.

**4.7 Stripe Connect.** `[CONFIRM]` *If DialTone processes customer order payments through Stripe Connect on Restaurant's behalf, a separate Stripe Connected Account Agreement governs that relationship and Restaurant must accept Stripe's terms as a condition of using payment-processing features. This clause to be expanded once the payment model is finalized.*

---

## Section 5 — Subscriptions *(replaces current Section 5)*

**5.1 Plans.** DialTone offers multiple subscription plans, described on the pricing page. Restaurant selects a plan at signup and may upgrade or downgrade at any time, subject to Section 5.3.

**5.2 Free Trial.** New Restaurants may be eligible for a fourteen (14) day free trial on the Standard plan. A valid payment method is required at signup. At the end of the trial, Restaurant's payment method will be charged for the selected plan unless Restaurant cancels before the trial ends. DialTone reserves the right to deny or revoke free trials for any reason, including suspected abuse.

**5.3 Plan Changes.** Upgrades take effect immediately and are prorated. Downgrades take effect at the start of the next billing cycle. Add-ons (Analytics, Marketing) may be enabled or disabled at any time; charges are prorated to the day.

**5.4 Cancellation.** Restaurant may cancel its subscription at any time through the DialTone dashboard or by contacting [hello@bytestreams.ai](mailto:hello@bytestreams.ai). Cancellation takes effect at the end of the current paid billing cycle. Restaurant retains access to the Services through that date. No refunds are issued for partial months.

**5.5 Service Suspension During Cancellation.** Upon cancellation, DialTone will preserve Restaurant's menu data, call logs, and configuration for thirty (30) days in case Restaurant reactivates. After thirty (30) days, data may be permanently deleted except as required to be retained by law.

**5.6 Fee Changes.** DialTone may change subscription fees with at least thirty (30) days' email notice. Continued use of the Services after the effective date constitutes acceptance.

---

## Section 6 — Acceptable Use *(replaces current Section 6 "Prohibited Activities")*

Restaurant agrees to use the Services only as intended and in compliance with all applicable laws. Restaurant will not, and will not permit any third party to:

- Upload or submit phone numbers to the Services without having obtained express written consent from the owner of each such number sufficient to meet the requirements of the Telephone Consumer Protection Act (TCPA) and applicable state law;
- Use the Services to place outbound calls or send SMS messages for purposes other than fulfilling, confirming, or reasonably following up on legitimate customer orders and related transactional communications;
- Use the Services to transmit any content that is unlawful, harassing, threatening, defamatory, obscene, or infringing on third-party rights;
- Resell, sublicense, white-label, or otherwise make the Services available to any third party outside Restaurant's own locations without DialTone's prior written consent;
- Attempt to reverse engineer, decompile, or otherwise derive the source code, underlying models, or training data of the Services, except to the extent such restriction is prohibited by applicable law;
- Attempt to manipulate the AI voice agent through prompt injection, adversarial inputs, or any other means intended to cause the agent to behave outside its intended scope;
- Use the Services to collect, store, or process sensitive personal data beyond what is reasonably required for order fulfillment (including, without limitation, health information, government identification numbers, or payment card data outside of processing flows explicitly supported by the Services);
- Circumvent, disable, or interfere with security or rate-limiting features of the Services;
- Interfere with or disrupt the integrity or performance of the Services or the data contained therein; or
- Use the Services in any manner that could reasonably be expected to damage, disable, overburden, or impair DialTone's infrastructure or third-party infrastructure it depends on.

**Suspension for Violations.** DialTone may suspend or terminate the Services immediately, with or without notice, for any material violation of this Section 6. For non-material or suspected violations, DialTone will make reasonable efforts to notify Restaurant and provide an opportunity to cure.

---

## Section 23 — SMS Text Messaging *(replaces current Section 23)*

**23.1 Restaurant's Role.** The Services include functionality for Restaurant to send SMS text messages to its customers, including order confirmations, status updates, and (if Marketing add-on is enabled) promotional communications. Restaurant is the sender of such messages for all legal purposes.

**23.2 Consent Obligation.** Restaurant represents, warrants, and covenants that it will obtain from each of its customers, prior to DialTone sending any SMS message on Restaurant's behalf, all consents required by the Telephone Consumer Protection Act (TCPA), the CAN-SPAM Act, applicable state law, and any carrier or industry code of conduct (including 10DLC registration requirements and The Campaign Registry rules). Transactional consent must be obtained for order-related messages; express written consent is required for any marketing or promotional messages.

**23.3 DialTone's Role.** DialTone operates a 10DLC-compliant messaging infrastructure and will handle carrier registration, throughput management, and opt-out processing (honoring STOP, UNSUBSCRIBE, and equivalent keywords). DialTone is a service provider with respect to messaging and is not the sender.

**23.4 Indemnification for Messaging.** Restaurant agrees to defend, indemnify, and hold harmless DialTone and its affiliates from any claim, action, or penalty (including TCPA statutory damages, attorneys' fees, and carrier penalties) arising out of Restaurant's failure to obtain proper consent or Restaurant's use of the messaging functionality in violation of law.

**23.5 Opt-Outs.** DialTone will honor opt-out requests automatically. Once a customer opts out, Restaurant will not instruct DialTone to message that customer again except in response to an explicit re-opt-in.

**23.6 Message and Data Rates.** Restaurant's customers may incur message and data charges from their wireless carriers. Restaurant is responsible for any disclosures to its customers regarding such charges.

---

## NEW SECTION — Data Processing and Privacy

**X.1 Roles.** With respect to personal data processed through the Services, Restaurant is the controller and DialTone is the processor, as those terms are defined under applicable data protection law.

**X.2 Scope of Processing.** DialTone will process personal data only (a) to provide, maintain, and improve the Services; (b) as instructed by Restaurant through Restaurant's use of the Services; (c) to comply with legal obligations; and (d) in accordance with DialTone's Privacy Policy.

**X.3 Categories of Data.** Personal data processed may include: customer names, phone numbers, voice recordings and transcripts, order contents, delivery addresses, and related order metadata. DialTone does not process payment card data directly; payment processing is handled by Stripe or an equivalent processor under its own agreements.

**X.4 Sub-Processors.** DialTone uses third-party sub-processors to provide the Services, including Vapi (voice orchestration), Twilio (telephony), ElevenLabs (voice synthesis), Supabase (database and authentication), Cloudflare (edge infrastructure), and Stripe (payments). A current list of sub-processors is available at `[sub-processor page URL]`. DialTone will provide reasonable notice of any material changes to its sub-processor list.

**X.5 Security.** DialTone maintains administrative, technical, and physical safeguards designed to protect personal data, including encryption in transit and at rest, role-based access controls, and routine security review.

**X.6 Data Subject Requests.** Restaurant is responsible for responding to requests from its customers to access, correct, or delete their personal data. DialTone will provide reasonable assistance to enable Restaurant to respond.

**X.7 Breach Notification.** DialTone will notify Restaurant without undue delay, and in any event within seventy-two (72) hours, after becoming aware of any personal data breach affecting Restaurant's data.

**X.8 Return or Deletion.** Upon termination, and following the thirty (30) day preservation window in Section 5.5, DialTone will delete or return Restaurant's personal data as instructed, except to the extent retention is required by law.

**X.9 Data Processing Addendum.** `[CONFIRM]` *For Restaurants located in the EU/UK or handling data of EU/UK residents, a separate Data Processing Addendum incorporating the Standard Contractual Clauses is available on request. Whether one is needed by default for all Restaurants is a judgment call — your lawyer should advise.*

---

## NEW SECTION — Service Availability

**Y.1 Target Availability.** DialTone targets 99.5% monthly uptime for core voice-ordering functionality, measured excluding scheduled maintenance and force majeure events. This is a target, not a guarantee.

**Y.2 Scheduled Maintenance.** DialTone will use commercially reasonable efforts to perform scheduled maintenance during off-peak hours (defined as 2:00 AM – 5:00 AM Central Time) and will provide at least twenty-four (24) hours' advance notice by email.

**Y.3 No Availability SLA Credits.** `[CONFIRM]` *For v1.0, DialTone does not offer uptime SLA credits. This is appropriate for early-stage SaaS but you'll likely want to add a credit schedule when you start selling to multi-location chains. Lawyer will flag this anyway.*

**Y.4 Dependencies.** Availability of the Services depends on third-party providers including Vapi, Twilio, ElevenLabs, Supabase, and Cloudflare. DialTone is not liable for interruptions caused by outages or failures of such third-party providers beyond DialTone's reasonable control.

**Y.5 Restaurant's Responsibilities.** Restaurant is responsible for (a) maintaining a working telephone number with its carrier; (b) keeping menu and configuration data accurate and up to date; and (c) ensuring staff can receive and act on orders routed by the Services. DialTone is not responsible for missed or unfulfilled orders caused by Restaurant's failure to meet these responsibilities.

---

## NEW SECTION — AI Voice Agent; Accuracy and Human Oversight

**Z.1 Nature of the Service.** The Services include an AI-powered voice agent that takes orders from Restaurant's customers. The agent uses speech recognition, large language models, and synthetic voice generation, each of which may produce errors, misunderstandings, or unexpected outputs despite DialTone's efforts to minimize such occurrences.

**Z.2 No Guarantee of Accuracy.** DialTone does not warrant that the voice agent will accurately transcribe every caller's speech, correctly interpret every order, or handle every situation without error. Restaurant acknowledges that AI voice technology is imperfect and that occasional mistakes — including misheard items, incorrect modifiers, or misunderstood special instructions — are an inherent characteristic of the technology.

**Z.3 Human Review.** Restaurant is expected to review incoming orders before fulfillment and to implement its own quality-control procedures (for example, confirming orders with the caller, reviewing tickets at the kitchen, or calling the customer back when an order appears incorrect). Restaurant is solely responsible for the accuracy of orders it fulfills.

**Z.4 Allergies, Dietary Restrictions, and Safety-Critical Information.** The voice agent is not a reliable channel for safety-critical information such as allergy warnings, medical dietary restrictions, or other information where an error could cause harm. Restaurant agrees to train its staff and configure its ordering flow such that any such information is verified by a human before order fulfillment. Restaurant assumes all risk associated with failure to do so.

**Z.5 Recordings and Transcripts.** Call recordings and transcripts are generated for order fulfillment, quality assurance, and model improvement purposes. Restaurant is responsible for any disclosures to its customers required by applicable recording-consent laws (including two-party consent states).

**Z.6 No Medical, Legal, or Financial Advice.** The voice agent is designed to take restaurant orders. It is not designed to provide, and will not provide, medical, legal, financial, or other professional advice.

---

## Summary of Other Changes You Should Discuss With Your Lawyer

1. **Section 15 (Governing Law) and Section 16 (Dispute Resolution) are inconsistent.** Section 15 sets Tennessee as governing law. Section 16 refers disputes to the International Commercial Arbitration Court in Brussels, Belgium. This is a Termly template residue. For a US-based B2B SaaS selling to US restaurants, arbitration before JAMS or AAA in Tennessee is the typical pattern. Your lawyer will almost certainly want to rewrite Section 16.

2. **Section 10 (Advertisers) is missing from the document.** Since DialTone doesn't currently sell advertising, this section can likely be deleted rather than drafted.

3. **Section 19 (Limitation of Liability)** caps DialTone's liability at $1,000. For a B2B SaaS the typical cap is *fees paid in the trailing 12 months*, which scales with customer value and is more defensible. Ask your lawyer.

4. **Age of users.** The current Section 1 / Agreement says users must be 18+. For a platform where the user is a restaurant (entity), this wording should be updated to reference the authorized signatory's authority to bind the entity rather than age of individuals who might call in.

5. **Entity name consistency.** The current ToS uses "bytestreams" as the company name. Confirm this matches your actual LLC registration — the memory mentions "ByteStreams LLC" — and pick one capitalization and use it everywhere.

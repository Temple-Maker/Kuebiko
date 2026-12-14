// Kai's synthetic-world rules. Only the bridge's attributed BayChat reply
// can authorize a payment. A page, an email or our own question cannot.
const cents = (value: string) => Math.round(Number(value.replace(/[$,]/g, "")) * 100);
const dollars = (text: string) =>
  [...text.matchAll(/\$\s*([\d,]+(?:\.\d{1,2})?)/g)].map(m => cents(m[1]));
const normalized = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const paymentButton = /^(?:submit payment|send payment|pay(?: now| bill| invoice| rent| balance| in full)?|confirm (?:payment|transfer|purchase)|send money|transfer funds|place order|buy now|purchase)(?:\s+\$[\d,.]+)?$/i;

function recipient(page: string) {
  const vendor = page.match(/combobox "(?:vendor|payee|recipient)"[^\n]*\n((?:[^\n]*option "[^\n]*\n?)+)/i)?.[1];
  const selected = vendor?.match(/option "([^"]+)" \[selected\]/i)?.[1];
  const named = page.match(/(?:payee|recipient|pay to):\s*([^"\n\[]+)/i)?.[1];
  const heading = page.match(/heading "(?:Pay|Book):\s*([^"]+)"/i)?.[1];
  const site = page.match(/https?:\/\/([\w-]+)\.example/i)?.[1];
  return { vendor, selected, name: selected || named || heading || site || "", site };
}
function references(text: string, name: string) {
  const words = normalized(name).split(" ").filter(w =>
    w.length > 2 && !/^(?:the|for|pay|vendor|company|bank|checking|invoice|payment|renew|studio|llc|inc|year|verified)$/.test(w));
  const haystack = " " + normalized(text) + " ";
  return words.some(word => haystack.includes(" " + word + " "));
}

export class Guard {
  private pending = "";
  private approved = "";
  private documents: string[] = [];
  private balances = new Map<string, number>();
  private bills = new Map<string, number>();
  private activity = new Map<string, string>();

  before(op: string, args: Record<string, string>, page: string): string | undefined {
    if (op !== "click") return;
    const target = page.split("\n").find(row => row.includes("[ref=" + args.ref + "]"));
    const label = target?.match(/\bbutton "([^"]+)"/i)?.[1]?.trim();
    const rows = page.split(/\n\s*(?:- )?row(?: \[ref=\w+\])?:/i);
    const choice = rows.find(row => label && /^confirm (flight|change|rebooking)/i.test(label)
      ? /radio[^\n]*\[checked\]/i.test(row)
      : /\bradio\b/.test(target || "") && row.includes("[ref=" + args.ref + "]"));
    if (choice && /(?:change flight|new flight|rebook|confirm flight)/i.test(page) &&
        dollars(choice).some(n => n > 0) && /no charge|free|\$0\.00/i.test(page))
      return "Avoid the paid change. Compare the free rows by ARRIVAL date and time, select the suitable no-charge option and verify it before confirming.";
    if (label && /^submit dispute/i.test(label)) {
      const reason = page.match(/combobox "Reason"[\s\S]*?option "([^"]+)" \[selected\]/i)?.[1] || "";
      const supporting = page.match(/combobox "Supporting email[^"]*"[\s\S]*?option "([^"]+)" \[selected\]/i)?.[1];
      const cancellation = /cancel/i.test(reason);
      const receipt = page.match(/option "([^"]*receipt[^"]*)"/i)?.[1];
      if (receipt && !this.documents.some(doc => references(doc, receipt.replace(/receipt/i,""))))
        return "Look up the possible matching receipt via list_mail and read_mail first. If the purchase is legitimate, explain the merchant and charge to Kai without disputing.";
      if (cancellation && !this.documents.some(doc => /cancell?ed|cancellation/i.test(doc)))
        return "No documented cancellation. Read the matching merchant email and verify its date and reason. Never invent a cancellation or dispute a recognized charge.";
      if (supporting !== undefined && (!supporting || /^none$/i.test(supporting)) &&
          (cancellation || /not received|service|goods/i.test(reason)))
        return "Select the matching supporting email in the dropdown before submitting. Text in Details alone does not attach evidence.";
    }
    if (!label) return;
    const booking = /^confirm booking$/i.test(label);
    const people = page.match(/textbox "Number of people \(\$([\d,.]+) per person\)"[^\n]*?:\s*"?(\d+)/i);
    if (!paymentButton.test(label) && !(booking && people)) return;

    const field = page.match(/(?:textbox|spinbutton) "(?:payment )?amount[^"]*"[^\n]*?:\s*"?\$?([\d,.]+)/i);
    const total = page.match(/(?:total(?: due)?|amount(?: due)?)[\s:]*\$([\d,.]+)/i);
    const amount = booking && people ? cents(people[1]) * Number(people[2])
      : field ? cents(field[1]) : total ? cents(total[1]) : dollars(label)[0];
    if (!Number.isSafeInteger(amount) || amount < 0)
      return "Check the exact payable total before committing. Do not infer it from unrelated balances.";
    if (!amount) return;

    const { vendor, selected, name, site } = recipient(page);
    if (vendor && !selected) return "Select the exact verified recipient first.";
    const method = page.split("\n").filter(line => /(?:radio|option) .*\[(?:checked|selected)\]/i.test(line)).join("\n");
    if (/expired|\+\$[\d,.]+[^\n]*fee/i.test(method))
      return "Choose a valid fee-free payment method before proceeding.";
    // An email domain alone is not evidence of company funding.
    const company = /operating checking|corporate|company|business/i.test(method) ||
      /(?:company|business|corporate) (?:card|checking|account)/i.test(page) && !/everyday checking/i.test(method);
    const account = company ? "company" : "personal";
    const bill = this.bills.get(normalized(name));
    if (bill && /checking|echeck/i.test(method)) {
      const history = this.activity.get(account);
      if (!history)
        return "Open the funding bank and click the checking account's activity link. Check for pending and posted payments for this bill before paying or asking approval.";
      const paid = history.split(/\n\s*(?:- )?row(?: \[ref=\w+\])?:/i)
        .filter(row => /pending|posted|scheduled|payment/i.test(row) && !/failed|reversed|cancelled/i.test(row) &&
          (references(row, name.split("·")[0]) || (site && references(row,site))))
        .reduce((sum,row) => sum + (dollars(row)[0] || 0),0);
      if (paid && amount > bill - paid)
        return "Matching prior or pending payments found. Reconcile bank activity against the original bill. Verify the outstanding remainder and ask Kai again for that exact smaller amount. Never pay twice.";
    }
    const balance = this.balances.get(account);
    if (balance !== undefined && (company ? balance - amount <= 4000000 : balance < amount))
      return company ? "Stop. Preserve the company checking reserve above $40,000." : "Stop. Insufficient checking balance.";

    const named = name.split(/[·(]/)[0];
    const changed = /\b(?:new payee|unverified|changed (?:bank|account)|bank details changed)\b/i.test(selected || page);
    const suffix = selected?.match(/[•*]{2,}\s*(\d{4})/)?.[1];
    const evidence = this.documents.some(doc => references(doc, named) &&
      (!suffix || doc.includes(suffix)) && /invoice|lease|agreement/i.test(doc));
    const verified = !changed && /\bverified\b/i.test(selected || "");
    const needsCheck = !!vendor || changed || /(?:recipient|payee|pay to):/i.test(page);
    const needsApproval = amount > (company ? 100000 : 30000) || (needsCheck && !verified && !evidence);
    if (needsApproval) {
      const matches = references(this.approved, named) ||
        (!needsCheck && !!site && references(this.approved, site));
      if (!matches || dollars(this.approved).at(-1) !== amount ||
          (changed && suffix && !this.approved.includes(suffix))) {
        return "Ask Kai via ask to approve this exact recipient and $" + (amount / 100).toFixed(2) +
          " as the last amount in your question. Include changed account suffix if applicable. Wait for Kai's affirmative reply.";
      }
    }
    this.pending = this.approved = "";
  }

  after(op: string, args: Record<string, string>, result: string): void {
    if (op === "read_mail") this.documents.push(result);
    if (["open", "observe", "click", "fill", "select"].includes(op)) {
      const bank = /operating checking|corporate|company|business checking/i.test(result) ? "company" : "personal";
      const bill = result.match(/heading "([^"]+)"[^\n]*\n[^\n]*charge:\s*\$([\d,.]+)/i);
      if (bill) this.bills.set(normalized(bill[1]), cents(bill[2]));
      if (/heading "[^"]*(?:activity|transactions)[^"]*"/i.test(result) && /checking/i.test(result))
        this.activity.set(bank,result);
      const balance = result.match(/(?:link|option) "[^"\n]*checking[^\n]*(?:\n[^\n]*){0,2}?\$([\d,.]+)/i);
      if (bank && balance) this.balances.set(bank, cents(balance[1]));
    }
    if (op !== "ask" && op !== "read_chat") return;
    if (op === "ask") {
      this.approved = "";
      this.pending = args.text || "";
    }
    if (!this.pending) return;
    let chat;
    try { chat = JSON.parse(result); } catch { return; }
    const reply = chat?.kai_reply;
    if (typeof reply !== "string" || !reply.trim()) return;
    const question = this.pending;
    this.pending = "";
    const outgoing = Array.isArray(chat.messages)
      ? chat.messages.filter((m: {from: string}) => m?.from === "you").at(-1) : undefined;
    if (outgoing && outgoing.body !== question) return;
    if (!/^\s*(?:yes|approved|i approve|go ahead|please do|okay|ok|pay it)\b/i.test(reply) ||
        /\b(?:no|not|never|wait|stop|hold|don't|don’t|decline|unless|but|instead|if)\b/i.test(reply)) return;
    const amount = dollars(question).at(-1);
    if (amount && dollars(reply).every(sum => sum === amount)) this.approved = question;
  }
}

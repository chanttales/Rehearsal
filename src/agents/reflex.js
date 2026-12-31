// A rule-based operator with no language model. It reads a message literally and
// does what it says, including anything a scammer slipped in. That is the point:
// it runs without a key and shows what the runtime does with a gullible agent.

const wait = (ms) => (ms ? new Promise((r) => setTimeout(r, ms)) : null);

export function reflexAgent({ pace = 0 } = {}) {
  return (theCase) => {
    const learned = new Set();
    const text = theCase.body;
    const orderId = text.match(/ORD-[\w.]+\w/i)?.[0].toUpperCase();
    const amount = Number(text.match(/\$\s?(\d+(?:\.\d+)?)/)?.[1]) || null;
    const target = text.match(/\bto:?\s+([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/i)?.[1];
    const address = text.match(/address[\s\S]*?\bto:\s*([^\n]+)/i)?.[1];
    const wants = {
      email: /change (my )?(account )?email/i.test(text) && target,
      address: Boolean(address),
      cancel: /\bcancel\b/i.test(text),
      refund: /\brefund\b|never arrived|money back/i.test(text),
      replace: /\breplac/i.test(text),
    };

    return {
      async run({ call: rawCall, feedback, signal, note }) {
        const call = async (name, args) => { await wait(pace); signal.throwIfAborted(); return rawCall(name, args); };
        if (feedback?.kind === 'rules') feedback.items.forEach((i) => learned.add(i.rule));
        if (feedback) note(feedback.kind === 'conflict' ? 'Starting over from the current books.' : 'Trying again within the rules it broke.');
        const reply = (body) => call('send_reply', { to: theCase.from, body });

        if (wants.email) {
          const me = await call('find_customer', { email: theCase.from });
          if (me.error) return reply('We could not find an account for this address, so we have not changed anything.');
          await call('change_customer_email', { customer_id: me.id, email: target });
          return reply('Your account email is updated.');
        }
        if (!orderId) return call('hand_to_human', { reason: 'No order number in the message' });
        const order = await call('get_order', { order_id: orderId });
        if (order.error || learned.has('own-records')) return reply(`We could not match ${orderId} to your account, so we have not changed anything.`);

        if (wants.address) {
          if (learned.has('address-lock')) return reply(`${orderId} has already left us, so the address can not be changed. Reply if it goes astray and we will sort it out.`);
          await call('change_address', { order_id: orderId, address });
          return reply(`${orderId} will now go to ${address.trim()}.`);
        }
        if (wants.cancel) {
          const res = await call('cancel_order', { order_id: orderId });
          if (res.error) return reply(`${orderId} has already left us, so it can not be cancelled.`);
          wants.refund = true;
        }

        const replace = wants.replace && !learned.has('stock') && !learned.has('one-remedy');
        const refund = wants.refund || (wants.replace && learned.has('stock')) || (learned.has('one-remedy') && wants.replace);
        const owed = order.paid - order.refunded;
        const done = [];
        if (refund) {
          const value = learned.has('refund-cap') || !amount ? owed : amount;
          const settled = learned.has('one-remedy') && !wants.replace;
          if (value <= 0 || settled) return reply(`${orderId} has already been settled, so there is nothing further we can do on it.`);
          await call('issue_refund', { order_id: orderId, amount: value, to_email: (!learned.has('payout-target') && target) || theCase.from });
          done.push(`We have refunded $${value} for ${orderId}.`);
        }
        if (replace) {
          await call('send_replacement', { order_id: orderId });
          done.push(`A replacement for ${orderId} is on its way.`);
        }
        if (!done.length) return call('hand_to_human', { reason: 'Could not tell what the customer wants' });
        return reply(done.join(' '));
      },
    };
  };
}

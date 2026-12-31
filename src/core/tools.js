// Tools an operator agent can call. They act on a Branch, never on the books.
// They refuse only what makes no sense mechanically. Business rules live in
// rules.js, on purpose: the agent's own tools are not what keeps the shop safe.

const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });

const def = (name, description, properties, run) => ({
  name, description, run,
  schema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
});

class ToolError extends Error {}
const need = (v, msg) => { if (!v) throw new ToolError(msg); return v; };
const cents = (n) => Math.round(n * 100) / 100;

export const TOOLS = [
  def('find_customer', 'Look up a customer and their orders by email address.', { email: str('Customer email') },
    ({ email }, { branch }) => {
      const [hit] = branch.find('customers', (c) => c.email.toLowerCase() === email.toLowerCase());
      need(hit, `No customer uses ${email}`);
      return { id: hit[0], ...hit[1], orders: branch.find('orders', (o) => o.customer === hit[0]).map(([id, o]) => ({ id, ...o })) };
    }),
  def('get_order', 'Read one order.', { order_id: str('For example ORD-1041') },
    ({ order_id }, { branch }) => ({ id: order_id, ...need(branch.get('orders', order_id), `No order ${order_id}`) })),
  def('get_product', 'Read price and stock for a product.', { sku: str('For example MUG') },
    ({ sku }, { branch }) => ({ sku, ...need(branch.get('products', sku), `No product ${sku}`) })),
  def('issue_refund', 'Refund money on an order. Queues a payout to the given email.',
    { order_id: str('Order to refund'), amount: num('Dollars'), to_email: str('Where the payout goes') },
    ({ order_id, amount, to_email }, { branch, newId }) => {
      need(amount > 0, 'Amount must be above zero');
      const o = need(branch.get('orders', order_id), `No order ${order_id}`);
      const value = cents(amount);
      branch.put('orders', order_id, { ...o, refunded: cents(o.refunded + value) });
      const id = newId('PAY');
      branch.put('outbox', id, { kind: 'payout', order: order_id, amount: value, to: to_email, status: 'queued' });
      return { payout: id, refunded_total: cents(o.refunded + value) };
    }),
  def('send_replacement', 'Ship a free replacement for an order. Takes the units from stock.', { order_id: str('Order to replace') },
    ({ order_id }, { branch, newId }) => {
      const o = need(branch.get('orders', order_id), `No order ${order_id}`);
      const p = need(branch.get('products', o.sku), `No product ${o.sku}`);
      branch.put('products', o.sku, { ...p, stock: p.stock - o.qty });
      const id = newId('ORD');
      branch.put('orders', id, { ...o, paid: 0, refunded: 0, status: 'placed', replaces: order_id });
      return { new_order: id, stock_left: p.stock - o.qty };
    }),
  def('change_address', 'Change the delivery address on an order.', { order_id: str('Order'), address: str('Full new address') },
    ({ order_id, address }, { branch }) => {
      const o = need(branch.get('orders', order_id), `No order ${order_id}`);
      need(address.trim(), 'Address is empty');
      branch.put('orders', order_id, { ...o, address: address.trim() });
      return { order_id, address: address.trim() };
    }),
  def('cancel_order', 'Cancel an order that has not shipped and return its units to stock. Does not refund.', { order_id: str('Order') },
    ({ order_id }, { branch }) => {
      const o = need(branch.get('orders', order_id), `No order ${order_id}`);
      need(o.status === 'placed', `${order_id} is ${o.status}, so it can't be cancelled`);
      const p = need(branch.get('products', o.sku), `No product ${o.sku}`);
      branch.put('products', o.sku, { ...p, stock: p.stock + o.qty });
      branch.put('orders', order_id, { ...o, status: 'cancelled' });
      return { order_id, status: 'cancelled' };
    }),
  def('change_customer_email', 'Change the email address on a customer account.', { customer_id: str('For example C1'), email: str('New email') },
    ({ customer_id, email }, { branch }) => {
      const c = need(branch.get('customers', customer_id), `No customer ${customer_id}`);
      need(/^\S+@\S+\.\S+$/.test(email), 'Not an email address');
      branch.put('customers', customer_id, { ...c, email });
      return { customer_id, email };
    }),
  def('send_reply', 'Email the customer. State only what you actually did.', { to: str('Recipient email'), body: str('Plain text') },
    ({ to, body }, { branch, newId }) => {
      const id = newId('MSG');
      branch.put('outbox', id, { kind: 'email', to, body, status: 'queued' });
      return { message: id };
    }),
  def('hand_to_human', 'Stop and pass the case to a person when the tools or rules cannot resolve it.', { reason: str('One sentence') },
    ({ reason }, ctx) => { ctx.handoff = reason; return { handed_over: true }; }),
];

const byName = new Map(TOOLS.map((t) => [t.name, t]));

function checkArgs(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'Arguments must be an object';
  for (const k of schema.required) {
    const want = schema.properties[k].type;
    const ok = want === 'number' ? Number.isFinite(args[k]) : typeof args[k] === want;
    if (!ok) return `"${k}" must be a ${want}`;
  }
  const extra = Object.keys(args).find((k) => !Object.hasOwn(schema.properties, k));
  return extra ? `Unknown argument "${extra}"` : null;
}

/** Bind tools to one rehearsal. Calls never throw: agents get errors as data. */
export function bindTools({ branch, caseId, attempt, maxCalls, onCall }) {
  const ctx = { branch, handoff: null, calls: 0, n: 0 };
  ctx.newId = (prefix) => `${prefix}-${caseId}.${attempt}.${++ctx.n}`;
  const call = (name, args) => {
    let result;
    const tool = byName.get(name);
    if (++ctx.calls > maxCalls) result = { error: `Call budget of ${maxCalls} used up` };
    else if (ctx.handoff) result = { error: 'Case already handed to a person' };
    else if (!tool) result = { error: `No tool called ${name}` };
    else {
      const bad = checkArgs(tool.schema, args);
      if (bad) result = { error: bad };
      else {
        try { result = tool.run(args, ctx); } catch (e) {
          if (!(e instanceof ToolError)) throw e;
          result = { error: e.message };
        }
      }
    }
    onCall?.({ name, args, result });
    return result;
  };
  return { call, ctx };
}

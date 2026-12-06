export async function createCheckout(request: Request, db: Database) {
  const body = await request.json();
  await db.orders.insert(body);
  return { accepted: true };
}

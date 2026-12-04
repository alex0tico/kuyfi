/** In-memory stand-in for the KV binding: records values and their TTLs. */
export class FakeKv {
	store = new Map<string, string>();
	ttl = new Map<string, number | undefined>();
	async get(key: string) {
		return this.store.get(key) ?? null;
	}
	async delete(key: string) {
		this.store.delete(key);
		this.ttl.delete(key);
	}
	async put(key: string, value: string, options?: {expirationTtl?: number}) {
		this.store.set(key, value);
		this.ttl.set(key, options?.expirationTtl);
	}
}

export const asKv = (kv: FakeKv) => kv as unknown as KVNamespace;

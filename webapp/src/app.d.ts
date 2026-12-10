declare global {
	namespace App {
		interface Error {}
		interface Locals {}
		interface PageData {}
		interface PageState { scaleSetEditId?: number; }
		interface Platform {}
	}
}

export {};
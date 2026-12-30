/**
 * Read a file as text and return its content base64-encoded via callback.
 * Used for CA certificates, private keys, etc.
 */
export function readFileAsBase64(file: File, onResult: (base64: string) => void): void {
	const reader = new FileReader();
	reader.onload = (e) => {
		const content = e.target?.result as string;
		onResult(btoa(content));
	};
	reader.readAsText(file);
}

/** Encode UTF-8 text as the base64 string expected by OpenAPI `format: byte` fields. */
export function encodeTextAsBase64(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let binary = '';
	const chunkSize = 0x8000;
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
	}
	return btoa(binary);
}

/** Decode an OpenAPI `format: byte` base64 string as UTF-8 text. */
export function decodeBase64AsText(base64: string): string {
	const binary = atob(base64);
	const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
	return new TextDecoder().decode(bytes);
}

/**
 * Handle a file input change event. Reads the selected file as base64.
 * Calls onClear if no file is selected.
 */
export function handleFileInputAsBase64(
	event: Event,
	onResult: (base64: string, fileName: string) => void,
	onClear?: () => void
): void {
	const target = event.target as HTMLInputElement;
	const file = target.files?.[0];
	if (!file) {
		onClear?.();
		return;
	}
	readFileAsBase64(file, (base64) => onResult(base64, file.name));
}

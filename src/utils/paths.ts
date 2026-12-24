export function toPosixPath(value: string): string {
	return value.replace(/\\/g, "/");
}

export function stripRelativePrefix(value: string): string {
	return toPosixPath(value).replace(/^(?:\.\/)+/, "");
}

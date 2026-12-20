export type NotesWhiteboardErrorCode =
	| "INVALID_PATH"
	| "PATH_ESCAPE"
	| "INVALID_ID"
	| "INVALID_NOTE"
	| "NOTE_TOO_LARGE"
	| "NOTE_NOT_FOUND"
	| "INVALID_SCENE"
	| "SCENE_TOO_LARGE"
	| "INVALID_WHITEBOARD"
	| "WHITEBOARD_TOO_LARGE"
	| "WHITEBOARD_NOT_FOUND"
	| "INVALID_QUERY"
	| "INVALID_INPUT";

export class NotesWhiteboardError extends Error {
	readonly code: NotesWhiteboardErrorCode;

	constructor(code: NotesWhiteboardErrorCode, message: string) {
		super(`${code}: ${message}`);
		this.name = "NotesWhiteboardError";
		this.code = code;
	}
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

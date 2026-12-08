export function extractMarkdownAnchors(markdown: string): Set<string>;
export function checkMarkdownLinks(root: string): string[];
export function checkConfigEnvParity(root: string): string[];
export function checkVersionPins(root: string): string[];
export function checkNoBlockingStdinRead(root: string): string[];
export function checkWorkflows(root: string): string[];
export function checkPluginManifests(root: string): string[];
export function runAllGuards(root?: string): string[];

/**
 * 测试共用的分片装载器:经假 __ModuleLoader__ 装载真分片,不抽源码文本。
 * 与 client.pack.js 的 loadPackChunk() 同一手法,所有离线套件共用这一份。
 */
import { readFileSync } from 'node:fs';

export function loadChunk(name) {
	const source = readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
	let definition = null;
	new Function('window', source)({ __ModuleLoader__: { load: (value) => { definition = value; } } });
	if (definition === null) throw new Error(`${name} 没有注册分片`);
	return definition.factory(() => { throw new Error(`${name} 不需要 require`); });
}

export const stateChunk = loadChunk('client.state.js');
export const createState = stateChunk.createState;
export const stateSlices = Object.fromEntries(
	Object.entries(createState({ TALLY_TREND_SHORT_MS: 3600000 })).map(([name, value]) => [name, Object.keys(value)]),
);
export const stateChunks = {
	'client.state.js': stateChunk,
	'client.state-machine.js': loadChunk('client.state-machine.js'),
};

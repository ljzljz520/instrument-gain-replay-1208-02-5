import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFixtureDocument, generateStaircaseGroups } from '../src/staircase.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outputDirectory = join(root, 'fixtures');
mkdirSync(outputDirectory, { recursive: true });

const groups = generateStaircaseGroups(25);
const document = buildFixtureDocument(groups);
const outputPath = join(outputDirectory, 'staircases.json');
writeFileSync(outputPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');

const pointCount = groups.reduce((sum, group) =>
  sum + group.channels.reduce((channelSum, channel) =>
    channelSum + channel.blocks.reduce((blockSum, block) => blockSum + block.points.length, 0), 0), 0);

console.log(`Generated ${groups.length} staircase groups`);
console.log(`Wrote ${outputPath}`);
console.log(`Labeled sample points: ${pointCount}`);
console.log(`Gears per instrument: ${document.gearCount}; instruments: ${document.instrumentCount}`);

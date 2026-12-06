import { mkdirSync, readdirSync } from 'fs';
import path from 'path';
import sharp from 'sharp';

// Label identifiers map directly to relative PNG paths beneath both folders.
const inputRoot = path.resolve('local_files/logos_origin');
const outputRoot = path.resolve('local_files/logos');

async function processDirectory(directory: string): Promise<number> {
  let count = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const input = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      count += await processDirectory(input);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.png')) {
      const output = path.join(outputRoot, path.relative(inputRoot, input));
      mkdirSync(path.dirname(output), { recursive: true });
      await sharp(input)
        .resize(240, 240, {
          fit: 'contain',
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        .ensureAlpha()
        .png()
        .toFile(output);
      count++;
    }
  }
  return count;
}

processDirectory(inputRoot)
  .then(count => console.log(`Processed ${count} logos into ${outputRoot}`))
  .catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });

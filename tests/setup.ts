import { existsSync } from 'node:fs';
import Module from 'node:module';

// The app loads sounds and pictures with require(). In tests the file name is
// enough, and a missing file still fails, as it would in the app.
const extensions = (
  Module as unknown as {
    _extensions: Record<string, (module: {exports: unknown}, file: string) => void>;
  }
)._extensions;
for (const type of ['.mp3', '.jpg', '.png', '.webp']) {
  extensions[type] = (module, file) => {
    if (!existsSync(file)) throw new Error(`Missing file: ${file}`);
    module.exports = file;
  };
}

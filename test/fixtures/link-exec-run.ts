const [code, out, err] = process.argv.slice(2);
process.stdout.write(out ?? "");
process.stderr.write(err ?? "");
process.exitCode = Number(code ?? "0");

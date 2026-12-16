const command = process.argv[2];

if (command === "init") {
  import("./config/init")
    .then((m) => m.runInit())
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
} else {
  import("./main")
    .then((m) => m.startAgent())
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

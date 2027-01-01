const express = require("express");
const path = require("path");
const provider = String(process.env.UNDRESS_PROVIDER || "nudeai").toLowerCase();

const app = express();
const port = process.env.PORT || 3000;

app.set("trust proxy", true);
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

app.get("/", (req, res) => res.redirect("/undress"));
app.get("/health", (req, res) => res.status(200).json({ status: "ok" }));

if (provider === "razdevai") {
  require("./undress-api").registerUndressRoutes(app);
  console.log("[server] provider: razdevai");
} else {
  require("./nudeai-api").registerNudeaiRoutes(app);
  console.log("[server] provider: nudeai");
}

if (require.main === module) {
  app.listen(port, "0.0.0.0", () => {
    console.log("Undress API listening on 0.0.0.0:" + port);
  });
}

module.exports = app;

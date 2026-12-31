const express = require("express");
const path = require("path");
const { registerUndressRoutes } = require("./undress-api");

const app = express();
const port = process.env.PORT || 3000;

app.set("trust proxy", true);
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

app.get("/", (req, res) => res.redirect("/undress"));
app.get("/health", (req, res) => res.status(200).json({ status: "ok" }));

registerUndressRoutes(app);

if (require.main === module) {
  app.listen(port, "0.0.0.0", () => {
    console.log("Undress API listening on 0.0.0.0:" + port);
  });
}

module.exports = app;

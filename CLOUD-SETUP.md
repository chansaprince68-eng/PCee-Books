# Deploy the PCee Books preview to Render

The included `render.yaml` defines a Node web service and a persistent disk. Render charges for paid compute and persistent disks. Review the current price in Render before creating the service.

1. Put the deployment files in a Git repository, with `render.yaml` at the repository root. Include `server.js`, `accounting-engine.js`, `package.json`, `public/`, and `.gitignore`. Do not include the local `data/` directory.
2. In the [Render dashboard](https://dashboard.render.com/), choose **New Blueprint** and connect the repository.
3. Review the service and disk charges, then create the Blueprint.
4. When deployment finishes, open the service's public Render URL. The hosted database starts empty on the persistent disk. Existing browser preview and local SQLite records are not automatically imported.

Render documents persistent disk behavior in its [disk guide](https://render.com/docs/disks) and the configuration format in its [Blueprint reference](https://render.com/docs/blueprint-spec).

This deployment package is for a demonstration. PCee Books still needs professional accounting validation, complete statutory integrations and commercial launch work before receiving real customer records.

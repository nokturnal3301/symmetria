import { version } from "../../../packages/runtime/package.json";
import { repo } from "../content";
import { ribbon } from "../motion/ribbon";
import { editor } from "./editor";
import { copy, icon } from "./icons";

export const home = () => `<div class="landing frame">
  <section class="hero" aria-label="Symmetria">
    <div class="intro">
      <div class="name"><h1>Symmetria</h1><a href="${repo}/blob/main/CHANGELOG.md" title="What's new in Symmetria">v${version} ${icon("right")}</a></div>
      <p>A type-safe <strong>PostgreSQL</strong> query builder for Node.js and Bun. Describe nested data in <strong>TypeScript</strong> and fetch it in a single SQL statement.</p>
      <div class="actions">
        <a class="primary" href="#get-started">Get started ${icon("arrow")}</a>
        <div class="install"><label>${icon("terminal")}<code>npm i symmetria pg</code>${icon("down")}
          <select aria-label="Package manager">
            <option value="npm i symmetria pg">npm</option>
            <option value="pnpm add symmetria pg">pnpm</option>
            <option value="yarn add symmetria pg">Yarn</option>
            <option value="bun add symmetria">Bun</option>
          </select>
        </label>${copy("install command")}</div>
      </div>
    </div>
    <div class="art">
      <div class="orbits" aria-hidden="true"><i></i><i></i></div>
      ${ribbon()}
      <button id="effect" aria-label="Scatter the particles" disabled>
        <canvas aria-hidden="true"></canvas>
      </button>
      <button class="motion" aria-label="Pause animation" title="Pause animation"></button>
    </div>
  </section>
  <script type="module" src="sculpture.js"></script>
  ${editor(true)}
</div>`;

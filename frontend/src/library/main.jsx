import { mountPage } from "../shared/page.jsx";
import { LibraryPage } from "./LibraryPage.jsx";

mountPage(LibraryPage);
await import("./controller.jsx");

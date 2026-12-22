import { House } from "lucide-react";
import { AccountMenu } from "../shared/AccountMenu.jsx";
import { AppHeader } from "../shared/AppHeader.jsx";
import { NavigationSearch } from "../shared/NavigationSearch.jsx";
import { NavigationDrawer } from "../shared/NavigationDrawer.jsx";
import { SidebarTrigger } from "./Sidebar.jsx";

export default function LibraryHeader({ signedIn, account, expire, pageHistory, phone, folderId, navigate, view, recordPrompt }) {
  return <AppHeader
    pageHistory={pageHistory}
    sidebar={signedIn && (phone ? <NavigationDrawer account={account} current={folderId ? "folders" : view} navigate={navigate} /> : <SidebarTrigger />)}
    destination={<a className="home-icon" href="/" aria-label="首页"><House /></a>}
    search={!recordPrompt && <NavigationSearch enabled={Boolean(signedIn)} inputId="search" />}
    account={signedIn && <AccountMenu key={account.id} account={account} expire={expire} />} />;
}

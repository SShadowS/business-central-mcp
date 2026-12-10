# Page workflows

## Open a record from a Business Central link

A web client link names the page and the record:

```
https://businesscentral.dynamics.com/<tenant>/<environment>/?company=CRONUS%20International%20Ltd.&page=21&bookmark=15_EgAAAAJ7BTEAMAAwADAAMA
http://bc29/BC/?company=CRONUS%20International%20Ltd.&page=21&bookmark=15_EgAAAAJ7BTEAMAAwADAAMA
```

Map it to `bc_open_page`:

| Link parameter | `bc_open_page` input |
|---|---|
| `page=21` | `pageId: 21` |
| `bookmark=15_EgAAAAJ7...` | `bookmark: "15_EgAAAAJ7..."`, copied as it is (URL-decode it only if the link has `%` escapes in it) |
| `company=...` | not an input: the session's company (see below) |

```json
{ "pageId": 21, "bookmark": "15_EgAAAAJ7BTEAMAAwADAAMA" }
```

- The bookmark identifies one record (its table and primary key) in the link's company. `bc_list_companies` shows the session's `currentCompany`; when the link's `company` (URL-decoded) is a different one, call `bc_switch_company` first. In the wrong company the bookmark does not fail: it opens that company's record with the same key.
- Select the record by its bookmark, not by the page title. The browser tab can show record or period context in its title; `bc_open_page` returns the page's own caption.
- Check the header's key fields after opening. A bookmark of a record that no longer exists either opens the nearest record or answers with an error dialog (the response has `isModal: true`).

## Read a page with a subpage (ListPlus, Document)

`bc_open_page` returns the whole page as sections (abbreviated: the real response also has `isModal`, `stateVersion` and a `caption` on every section):

```json
{
  "pageContextId": "session:page:50994:...",
  "pageType": "ListPlus",
  "caption": "...",
  "sections": [
    { "sectionId": "header", "kind": "header", "fields": [...], "actions": [...] },
    { "sectionId": "lines", "kind": "lines", "caption": "...", "rows": [...] },
    { "sectionId": "factbox:...", "kind": "factbox", "fields": [...] }
  ]
}
```

- The subpage's rows are in its own section, not in the header: the first list subpage is `lines`, a card-style subpage `subpage:<caption>`, a FactBox `factbox:<caption>`; a second section with the same id gets `#2` (`lines#2`, `factbox:<caption>#2`). Pass that `sectionId` as `section` to `bc_read_data`, `bc_write_data` and `bc_execute_action`.
- Run a page action by the caption the response lists in the header's `actions`: `bc_execute_action { pageContextId, action: "<caption>" }`. Captions are the page's own and depend on the page and the user's language. A caption such as "Back", "Forward" or "Next" can be the page's own action (for example moving the displayed period), not navigation away from the page.
- An action can change the subpage's rows. Read them again with `bc_read_data { pageContextId, section: "lines" }`, then close the page with `bc_close_page { pageContextId }`.

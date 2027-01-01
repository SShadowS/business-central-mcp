// Fixtures for bc_run_report (review of PR #130). None of them writes a record.

/// Runs at once: BC opens no request page for it.
report 50960 "MCP No Request Page"
{
    Caption = 'MCP No Request Page';
    UsageCategory = None;
    ProcessingOnly = true;
    UseRequestPage = false;

    dataset
    {
        dataitem(Customer; Customer)
        {
            RequestFilterFields = "No.";
            trigger OnPreDataItem()
            begin
                CurrReport.Break();
            end;
        }
    }

    trigger OnPostReport()
    begin
        Message('MCP report 50960 ran.');
    end;
}

/// Asks before its request page opens.
report 50961 "MCP Confirm Before Page"
{
    Caption = 'MCP Confirm Before Page';
    UsageCategory = None;
    ProcessingOnly = true;

    dataset
    {
        dataitem(Customer; Customer)
        {
            RequestFilterFields = "No.";
            trigger OnPreDataItem()
            begin
                CurrReport.Break();
            end;
        }
    }

    trigger OnInitReport()
    begin
        if not Confirm('MCP report 50961: open the request page?') then
            CurrReport.Quit();
    end;

    trigger OnPostReport()
    begin
        Message('MCP report 50961 ran.');
    end;
}

/// Asks while its request page opens.
report 50962 "MCP Confirm With Page"
{
    Caption = 'MCP Confirm With Page';
    UsageCategory = None;
    ProcessingOnly = true;

    dataset
    {
        dataitem(Customer; Customer)
        {
            RequestFilterFields = "No.";
            trigger OnPreDataItem()
            begin
                CurrReport.Break();
            end;
        }
    }

    requestpage
    {
        trigger OnOpenPage()
        begin
            if Confirm('MCP report 50962: a question with the request page?') then;
        end;
    }

    trigger OnPostReport()
    begin
        Message('MCP report 50962 ran.');
    end;
}

/// Two data items, each with a request filter on "No.".
report 50963 "MCP Two Data Items"
{
    Caption = 'MCP Two Data Items';
    UsageCategory = None;

    dataset
    {
        dataitem(Customer; Customer)
        {
            RequestFilterFields = "No.";
            column(CustomerNo; "No.") { }
            column(CustomerName; Name) { }
        }
        dataitem(Vendor; Vendor)
        {
            RequestFilterFields = "No.";
            column(VendorNo; "No.") { }
            column(VendorName; Name) { }
        }
    }
}

/// Asks after the format was chosen, before it produces the file.
report 50964 "MCP Confirm Before File"
{
    Caption = 'MCP Confirm Before File';
    UsageCategory = None;

    dataset
    {
        dataitem(Customer; Customer)
        {
            RequestFilterFields = "No.";
            column(CustomerNo; "No.") { }
        }
    }

    trigger OnPreReport()
    begin
        if not Confirm('MCP report 50964: produce the file?') then
            CurrReport.Quit();
    end;
}

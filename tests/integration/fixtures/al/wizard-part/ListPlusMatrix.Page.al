// #68 (SwissSalary TapBoard shape): a ListPlus page on a record, with a matrix ListPart in the
// content area that the parent fills from a temporary table in OnAfterGetRecord, and a FactBox.
page 50994 "MCP ListPlus Matrix"
{
    PageType = ListPlus;
    Caption = 'MCP ListPlus Matrix';
    SourceTable = Customer;
    Editable = false;

    layout
    {
        area(Content)
        {
            group(General)
            {
                field("No."; Rec."No.") { ApplicationArea = All; }
                field(Name; Rec.Name) { ApplicationArea = All; }
            }
            part(Matrix; "MCP Matrix Part")
            {
                ApplicationArea = All;
                Caption = 'Matrix';
            }
        }
        area(FactBoxes)
        {
            part(Summary; "Customer Statistics FactBox")
            {
                ApplicationArea = All;
                Caption = 'Summary';
                SubPageLink = "No." = field("No.");
            }
        }
    }

    trigger OnAfterGetCurrRecord()
    begin
        CurrPage.Matrix.Page.Load(Rec."No.");
    end;
}

page 50995 "MCP Matrix Part"
{
    PageType = ListPart;
    Caption = 'Matrix';
    SourceTable = "Name/Value Buffer";
    SourceTableTemporary = true;
    Editable = false;

    layout
    {
        area(Content)
        {
            repeater(Rows)
            {
                field(Name; Rec.Name) { ApplicationArea = All; Caption = 'Row'; }
                field(Value; Rec.Value) { ApplicationArea = All; Caption = 'Value'; }
            }
        }
    }

    procedure Load(CustomerNo: Code[20])
    var
        i: Integer;
    begin
        Rec.Reset();
        Rec.DeleteAll();
        for i := 1 to 3 do begin
            Rec.Init();
            Rec.ID := i;
            Rec.Name := StrSubstNo('%1-%2', CustomerNo, i);
            Rec.Value := Format(i * 10);
            Rec.Insert();
        end;
        if Rec.FindFirst() then;
        CurrPage.Update(false);
    end;
}

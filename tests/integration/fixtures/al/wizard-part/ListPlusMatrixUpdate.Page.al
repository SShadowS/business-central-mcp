// #68, the reporter's shape (issue edit, 2026-12-07): the parent fills the temporary matrix in
// OnAfterGetRecord, then calls CurrPage.<part>.Page.Update(false); the part's value column caption
// is a dynamic CaptionClass the load sets. The part follows a group of header fields.
page 50997 "MCP ListPlus Matrix Update"
{
    PageType = ListPlus;
    Caption = 'MCP ListPlus Matrix Update';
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
            part(Matrix; "MCP Matrix Part Caption")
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

    trigger OnAfterGetRecord()
    begin
        CurrPage.Matrix.Page.Load(Rec."No.");
        CurrPage.Matrix.Page.Update(false);
    end;
}

page 50999 "MCP Matrix Part Caption"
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
                field(Value; Rec.Value) { ApplicationArea = All; CaptionClass = '3,' + ValueCaption; }
            }
        }
    }

    var
        ValueCaption: Text;

    procedure Load(CustomerNo: Code[20])
    var
        i: Integer;
    begin
        ValueCaption := 'Amount ' + CustomerNo;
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
    end;
}

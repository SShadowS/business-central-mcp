// #68 variant of page 50994: the matrix part hidden until the parent loads a record.
page 50998 "MCP ListPlus Hidden Matrix"
{
    PageType = ListPlus;
    Caption = 'MCP ListPlus Hidden Matrix';
    SourceTable = Customer;
    Editable = false;

    layout
    {
        area(Content)
        {
            group(General)
            {
                field("No."; Rec."No.") { ApplicationArea = All; }
            }
            part(Matrix; "MCP Matrix Part")
            {
                ApplicationArea = All;
                Caption = 'Matrix';
                Visible = MatrixVisible;
            }
        }
    }

    var
        MatrixVisible: Boolean;

    trigger OnAfterGetCurrRecord()
    begin
        MatrixVisible := true;
        CurrPage.Matrix.Page.Load(Rec."No.");
    end;
}
